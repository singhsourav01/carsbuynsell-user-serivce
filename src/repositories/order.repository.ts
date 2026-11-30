import { OrderStatus } from "@prisma/client";
import prisma from "../configs/prisma.config";
import { orderSelect } from "../constants/order.constant";
import { SUBSCRIPTION_ERRORS } from "../constants/subscription.constant";
import { findLiveSubscriptions, getSlotState, syncRemainingUses } from "./subscription.repository";
import { queryHandler } from "../utils/helper";
import { ApiError } from "common-microservices-utils";
import { StatusCodes } from "http-status-codes";

class OrderRepository {
    findByBuyerId = async (buyer_id: string, page: number, take: number) => {
        const skip = (page - 1) * take;
        const [orders, count] = await queryHandler(() =>
            prisma.$transaction([
                prisma.orders.findMany({
                    where: { ord_buyer_id: buyer_id },
                    select: orderSelect,
                    take,
                    skip,
                    orderBy: { ord_created_at: "desc" },
                }),
                prisma.orders.count({ where: { ord_buyer_id: buyer_id } }),
            ])
        );
        return { orders, count, page, take };
    };

    findById = async (ord_id: string) => {
        return queryHandler(() =>
            prisma.orders.findUnique({
                where: { ord_id },
                select: orderSelect,
            })
        );
    };

    findAll = async (page: number, take: number, status?: OrderStatus) => {
        const skip = (page - 1) * take;
        const where: any = {};
        if (status) where.ord_status = status;

        const [orders, count] = await queryHandler(() =>
            prisma.$transaction([
                prisma.orders.findMany({
                    where,
                    select: orderSelect,
                    take,
                    skip,
                    orderBy: { ord_created_at: "desc" },
                }),
                prisma.orders.count({ where }),
            ])
        );
        return { orders, count, page, take };
    };

    /**
     * Records a Buy Now request. Many users can request the same listing;
     * each user can request a given listing only once. The listing stays
     * ACTIVE. Like an auction bid, the request takes one of the user's
     * subscription slots (max SUBSCRIPTION_LIMIT live engagements across
     * auctions and Buy Now); the slot is freed when the listing stops being live.
     */
    buyNow = async (listing_id: string, buyer_id: string) => {
        return queryHandler(async () => {
            return await prisma.$transaction(async (tx) => {
                // Lock the listing row FIRST (before any plain read) so concurrent buyers
                // are handled strictly one after the other: the second one waits here and
                // then sees the first buyer's order below.
                await tx.listings.updateMany({
                    where: { lst_id: listing_id },
                    data: { lst_updated_at: new Date() },
                });

                const listing = await tx.listings.findUnique({
                    where: { lst_id: listing_id },
                });

                if (!listing) throw new ApiError(StatusCodes.BAD_REQUEST, "LISTING_NOT_FOUND");
                if (listing.lst_status !== "ACTIVE") throw new ApiError(StatusCodes.BAD_REQUEST, "LISTING_NOT_ACTIVE");
                if (listing.lst_type !== "BUY_NOW") throw new ApiError(StatusCodes.BAD_REQUEST, "LISTING_NOT_BUY_NOW");
                if (listing.lst_seller_id === buyer_id) throw new ApiError(StatusCodes.BAD_REQUEST, "CANNOT_BUY_OWN_LISTING");

                // First come, first served: if ANY buyer already has a live order on
                // this vehicle, nobody else can order it
                const claimedByAnyone = await tx.orders.findFirst({
                    where: {
                        ord_listing_id: listing_id,
                        ord_status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] },
                    },
                    select: { ord_buyer_id: true },
                });
                if (claimedByAnyone && claimedByAnyone.ord_buyer_id !== buyer_id)
                    throw new ApiError(StatusCodes.CONFLICT, "LISTING_ALREADY_CLAIMED");

                // Check this user hasn't already requested this listing
                const existingOrder = await tx.orders.findFirst({
                    where: {
                        ord_listing_id: listing_id,
                        ord_buyer_id: buyer_id,
                        ord_status: { not: OrderStatus.CANCELLED },
                    },
                });
                if (existingOrder) throw new ApiError(StatusCodes.BAD_REQUEST, "ALREADY_PURCHASED");

                // Needs an active (non-sell) subscription
                const liveSubs = await findLiveSubscriptions(buyer_id, tx);
                if (liveSubs.length === 0)
                    throw new ApiError(StatusCodes.FORBIDDEN, SUBSCRIPTION_ERRORS.SUBSCRIPTION_NOT_FOUND);

                // Lock the subscription row so two simultaneous requests from the
                // same user are handled one after the other and can't both take the last slot
                await tx.subscriptions.update({
                    where: { sub_id: liveSubs[0].sub_id },
                    data: { sub_updated_at: new Date() },
                });

                // 3 slots per live subscription; the engagement is attached to one with a free slot
                const slots = await getSlotState(buyer_id, tx);
                if (slots.available <= 0 || !slots.pick)
                    throw new ApiError(StatusCodes.BAD_REQUEST, SUBSCRIPTION_ERRORS.BUY_NOW_LIMIT_REACHED);
                const subscription = slots.pick;

                // One engagement per user per listing: reuse an old closed one
                // (e.g. from a cancelled order) instead of creating a duplicate
                const existingEngagement = await tx.engagements.findUnique({
                    where: {
                        eng_user_id_eng_listing_id: {
                            eng_user_id: buyer_id,
                            eng_listing_id: listing_id,
                        },
                    },
                });
                if (existingEngagement) {
                    await tx.engagements.update({
                        where: { eng_id: existingEngagement.eng_id },
                        data: {
                            eng_subscription_id: subscription.sub_id,
                            eng_type: "BUY_NOW",
                            eng_status: "ACTIVE",
                            eng_closed_at: null,
                        },
                    });
                } else {
                    await tx.engagements.create({
                        data: {
                            eng_user_id: buyer_id,
                            eng_subscription_id: subscription.sub_id,
                            eng_listing_id: listing_id,
                            eng_type: "BUY_NOW",
                            eng_status: "ACTIVE",
                        },
                    });
                }

                // Create order record. The vehicle is now locked to this buyer and is
                // hidden from user-facing lists (see excludeClaimedBuyNowWhere)
                const order = await tx.orders.create({
                    data: {
                        ord_buyer_id: buyer_id,
                        ord_listing_id: listing_id,
                        ord_amount: listing.lst_price,
                        ord_status: OrderStatus.CONFIRMED,
                    },
                    select: orderSelect,
                });

                await syncRemainingUses(buyer_id, tx);

                return order;
            });
        });
    };

    updateStatus = async (ord_id: string, ord_status: OrderStatus) => {
        return queryHandler(() =>
            prisma.$transaction(async (tx) => {
                const order = await tx.orders.update({
                    where: { ord_id },
                    data: { ord_status },
                    select: orderSelect,
                });
                // A cancelled / refunded Buy Now request gives the slot back
                if (ord_status === OrderStatus.CANCELLED || ord_status === OrderStatus.REFUNDED) {
                    const full = await tx.orders.findUnique({
                        where: { ord_id },
                        select: { ord_buyer_id: true, ord_listing_id: true },
                    });
                    if (full) {
                        await tx.engagements.updateMany({
                            where: {
                                eng_user_id: full.ord_buyer_id,
                                eng_listing_id: full.ord_listing_id,
                                eng_type: "BUY_NOW",
                                eng_status: "ACTIVE",
                            },
                            data: { eng_status: "CLOSED", eng_closed_at: new Date() },
                        });
                        await syncRemainingUses(full.ord_buyer_id, tx);
                    }
                }
                return order;
            })
        );
    };
}

export default OrderRepository;
