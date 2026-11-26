import { OrderStatus, SubscriptionStatus } from "@prisma/client";
import prisma from "../configs/prisma.config";
import { orderSelect } from "../constants/order.constant";
import { SELL_PLAN_ID, SUBSCRIPTION_ERRORS, SUBSCRIPTION_LIMIT } from "../constants/subscription.constant";
import { countUsedSlots, syncRemainingUses } from "./subscription.repository";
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
                const listing = await tx.listings.findUnique({
                    where: { lst_id: listing_id },
                });

                if (!listing) throw new ApiError(StatusCodes.BAD_REQUEST, "LISTING_NOT_FOUND");
                if (listing.lst_status !== "ACTIVE") throw new ApiError(StatusCodes.BAD_REQUEST, "LISTING_NOT_ACTIVE");
                if (listing.lst_type !== "BUY_NOW") throw new ApiError(StatusCodes.BAD_REQUEST, "LISTING_NOT_BUY_NOW");
                if (listing.lst_seller_id === buyer_id) throw new ApiError(StatusCodes.BAD_REQUEST, "CANNOT_BUY_OWN_LISTING");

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
                const subscription = await tx.subscriptions.findFirst({
                    where: {
                        sub_user_id: buyer_id,
                        sub_status: SubscriptionStatus.ACTIVE,
                        sub_expires_at: { gt: new Date() },
                        sub_plan_id: { not: SELL_PLAN_ID },
                    },
                    orderBy: { sub_created_at: "desc" },
                });
                if (!subscription)
                    throw new ApiError(StatusCodes.FORBIDDEN, SUBSCRIPTION_ERRORS.SUBSCRIPTION_NOT_FOUND);

                // Lock the subscription row so two simultaneous requests from the
                // same user are handled one after the other and can't both take the last slot
                await tx.subscriptions.update({
                    where: { sub_id: subscription.sub_id },
                    data: { sub_updated_at: new Date() },
                });

                const used = await countUsedSlots(buyer_id, tx);
                if (used >= SUBSCRIPTION_LIMIT)
                    throw new ApiError(StatusCodes.BAD_REQUEST, SUBSCRIPTION_ERRORS.BUY_NOW_LIMIT_REACHED);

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

                // Create order record (vehicle is not locked to a single user;
                // the listing stays visible to all other users)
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
