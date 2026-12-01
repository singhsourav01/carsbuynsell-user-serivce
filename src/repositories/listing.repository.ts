import { ListingStatus, ListingType, FuelType, TransmissionType, BodyType, OwnershipType, Prisma } from "@prisma/client";
import { ApiError } from "common-microservices-utils";
import { StatusCodes } from "http-status-codes";
import prisma from "../configs/prisma.config";
import { listingSelect, excludeClaimedBuyNowWhere, notDeletedWhere } from "../constants/listing.constant";
import { queryHandler } from "../utils/helper";
import { syncRemainingUses } from "./subscription.repository";
import { createListingType, ListingQueryDTO, updateListingType } from "../types/listing.types";

class ListingRepository {
    findAll = async (query: ListingQueryDTO, opts: { hideClaimed?: boolean; includeDeleted?: boolean } = {}) => {
        const page = Number(query.page || "1");
        const take = Number(query.page_size || "10");
        const skip = (page - 1) * take;

        // Default to ACTIVE status unless explicitly specified (admin may want to see all)
        const where: any = {
            lst_status: query.status ? query.status as ListingStatus : ListingStatus.ACTIVE
        };

        // User-facing lists hide vehicles already claimed by a Buy Now buyer
        if (opts.hideClaimed) Object.assign(where, excludeClaimedBuyNowWhere);
        // Soft-deleted listings are hidden from users; admins still see them
        if (opts.hideClaimed && !opts.includeDeleted) Object.assign(where, notDeletedWhere);

        if (query.search) {
            where.OR = [
                { lst_title: { contains: query.search } },
                { lst_description: { contains: query.search } },
            ];
        }
        if (query.category) where.lst_category_id = query.category;
        if (query.type) where.lst_type = query.type as ListingType;
        if (query.is_featured === "true") where.lst_is_featured = true;
        if (query.min_price || query.max_price) {
            where.lst_price = {};
            if (query.min_price) where.lst_price.gte = Number(query.min_price);
            if (query.max_price) where.lst_price.lte = Number(query.max_price);
        }

        // Vehicle details filters
        const vehicleFilters: any = {};
        
        if (query.fuel_type) {
            const fuelTypes = query.fuel_type.split(',').map(f => f.trim().toUpperCase()) as FuelType[];
            vehicleFilters.lvd_fuel_type = { in: fuelTypes };
        }
        
        if (query.transmission) {
            const transmissions = query.transmission.split(',').map(t => t.trim().toUpperCase()) as TransmissionType[];
            vehicleFilters.lvd_transmission = { in: transmissions };
        }
        
        if (query.body_type) {
            const bodyTypes = query.body_type.split(',').map(b => b.trim().toUpperCase()) as BodyType[];
            vehicleFilters.lvd_body_type = { in: bodyTypes };
        }
        
        if (query.ownership) {
            const ownerships = query.ownership.split(',').map(o => o.trim().toUpperCase()) as OwnershipType[];
            vehicleFilters.lvd_ownership = { in: ownerships };
        }
        
        if (query.min_year || query.max_year) {
            vehicleFilters.lvd_year = {};
            if (query.min_year) vehicleFilters.lvd_year.gte = Number(query.min_year);
            if (query.max_year) vehicleFilters.lvd_year.lte = Number(query.max_year);
        }
        
        if (query.min_km || query.max_km) {
            vehicleFilters.lvd_kilometers = {};
            if (query.min_km) vehicleFilters.lvd_kilometers.gte = Number(query.min_km);
            if (query.max_km) vehicleFilters.lvd_kilometers.lte = Number(query.max_km);
        }

        // Apply vehicle filters if any exist
        if (Object.keys(vehicleFilters).length > 0) {
            where.vehicle_details = vehicleFilters;
        }

        const [listings, count] = await queryHandler(() =>
            prisma.$transaction([
                prisma.listings.findMany({
                    where,
                    select: listingSelect,
                    take,
                    skip,
                    orderBy: { lst_created_at: "desc" },
                }),
                prisma.listings.count({ where }),
            ])
        );

        return { listings, count, page, take };
    };

    findById = async (lst_id: string, opts: { hideClaimed?: boolean; viewer_id?: string; includeDeleted?: boolean } = {}) => {
        // A claimed Buy Now vehicle is hidden from everyone except the buyer who
        // owns the order (and the seller), so order history keeps working.
        const claimedFilter = opts.hideClaimed
            ? opts.viewer_id
                ? {
                      OR: [
                          excludeClaimedBuyNowWhere,
                          { orders: { some: { ord_buyer_id: opts.viewer_id } } },
                          { lst_seller_id: opts.viewer_id },
                      ],
                  }
                : excludeClaimedBuyNowWhere
            : {};
        // Soft-deleted listings are hidden from users; admins still see them
        const deletedFilter = opts.hideClaimed && !opts.includeDeleted ? notDeletedWhere : {};
        return queryHandler(() =>
            // findFirst (not findUnique) so the claimed-vehicle filter can be applied
            prisma.listings.findFirst({
                where: { lst_id, ...claimedFilter, ...deletedFilter },
                select: listingSelect,
            })
        );
    };

    findByIdRaw = async (lst_id: string) => {
        return queryHandler(() =>
            prisma.listings.findUnique({ where: { lst_id } })
        );
    };

    create = async (data: createListingType) => {
        return queryHandler(() =>
            prisma.listings.create({
                data: data as any,
                select: listingSelect,
            })
        );
    };

    /**
     * Closes all active engagements on a listing and gives each bidder their
     * slot back. Must run whenever a live auction stops being live (ended,
     * status changed, type changed or deleted), or the slots stay locked.
     */
    private releaseEngagements = async (
        tx: Prisma.TransactionClient,
        listing_id: string,
        keepWinner = false
    ) => {
        // When an auction ends normally the highest bidder wins the vehicle: their
        // slot is NOT given back. Everyone else (the losing bidders) gets theirs
        // restored. Ties go to the earliest bid.
        let winner_id: string | null = null;
        if (keepWinner) {
            const topBid = await tx.bids.findFirst({
                where: { bid_listing_id: listing_id },
                orderBy: [{ bid_amount: "desc" }, { bid_created_at: "asc" }],
                select: { bid_bidder_id: true },
            });
            winner_id = topBid?.bid_bidder_id ?? null;
        }
        const releasable = {
            eng_listing_id: listing_id,
            eng_status: "ACTIVE" as const,
            ...(winner_id ? { eng_user_id: { not: winner_id } } : {}),
        };

        const activeEngagements = await tx.engagements.findMany({
            where: releasable,
            select: { eng_user_id: true },
        });

        await tx.engagements.updateMany({
            where: releasable,
            data: { eng_status: "CLOSED", eng_closed_at: new Date() },
        });

        // Recount each bidder's slots from their remaining live auctions
        for (const { eng_user_id } of activeEngagements) {
            await syncRemainingUses(eng_user_id, tx);
        }

        return activeEngagements.length;
    };

    update = async (lst_id: string, data: updateListingType) => {
        return queryHandler(() =>
            prisma.$transaction(async (tx) => {
                const current = await tx.listings.findUnique({
                    where: { lst_id },
                    select: { lst_type: true, lst_status: true, lst_auction_end: true },
                });
                const next = data as any;

                // Correcting an auction's end date: the new date must be in the future,
                // and an auction that already ended (EXPIRED) because of the wrong date
                // goes live again instead of staying "ended".
                const nextType = next.lst_type ?? current?.lst_type;
                if (nextType === ListingType.AUCTION && next.lst_auction_end instanceof Date) {
                    const newEnd: Date = next.lst_auction_end;
                    const dateChanged =
                        newEnd.getTime() !== (current?.lst_auction_end?.getTime() ?? NaN);
                    if (Number.isNaN(newEnd.getTime()))
                        throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid auction end date");
                    if (dateChanged) {
                        if (newEnd.getTime() <= Date.now())
                            throw new ApiError(StatusCodes.BAD_REQUEST, "Auction end date must be in the future");
                        if (
                            current?.lst_status === ListingStatus.EXPIRED &&
                            (next.lst_status === undefined || next.lst_status === ListingStatus.EXPIRED)
                        )
                            next.lst_status = ListingStatus.ACTIVE;
                    }
                }
                // Slots are held by live auctions and live Buy Now listings alike;
                // release them when the listing goes inactive or changes type
                const wasLive = current?.lst_status === ListingStatus.ACTIVE;
                const stillLive =
                    (next.lst_type ?? current?.lst_type) === current?.lst_type &&
                    (next.lst_status ?? current?.lst_status) === ListingStatus.ACTIVE;
                // An auction moved to SOLD / EXPIRED has ended normally → winner keeps their slot
                const auctionEnded =
                    current?.lst_type === ListingType.AUCTION &&
                    (next.lst_type ?? current?.lst_type) === ListingType.AUCTION &&
                    (next.lst_status === ListingStatus.SOLD || next.lst_status === ListingStatus.EXPIRED);
                if (wasLive && !stillLive)
                    await this.releaseEngagements(tx, lst_id, auctionEnded);

                return tx.listings.update({
                    where: { lst_id },
                    data: next,
                    select: listingSelect,
                });
            })
        );
    };

    /**
     * Soft delete: the listing, its orders, bids and engagements are all kept as
     * they are; the listing is only flagged hidden (lst_is_deleted) so it is no
     * longer displayed. A still-ACTIVE listing can't be bid on / bought any more,
     * so the slots held on it are given back. A SOLD / ended one keeps its
     * winner's slot, exactly as before.
     */
    delete = async (lst_id: string) => {
        return queryHandler(() =>
            prisma.$transaction(async (tx) => {
                const current = await tx.listings.findUnique({
                    where: { lst_id },
                    select: { lst_status: true },
                });
                // Gives the slots back and re-syncs sub_remaining_uses for each bidder
                if (current?.lst_status === ListingStatus.ACTIVE) {
                    await this.releaseEngagements(tx, lst_id);
                }
                return tx.listings.update({
                    where: { lst_id },
                    data: { lst_is_deleted: true, lst_deleted_at: new Date() },
                });
            })
        );
    };

    findBySellerId = async (seller_id: string, page: number, take: number) => {
        const skip = (page - 1) * take;
        const [listings, count] = await queryHandler(() =>
            prisma.$transaction([
                prisma.listings.findMany({
                    where: { lst_seller_id: seller_id, ...notDeletedWhere },
                    select: listingSelect,
                    take,
                    skip,
                    orderBy: { lst_created_at: "desc" },
                }),
                prisma.listings.count({ where: { lst_seller_id: seller_id, ...notDeletedWhere } }),
            ])
        );
        return { listings, count, page, take };
    };

    getListingByCategoryId = async (cat_id: string, page: number, take: number) => {
        const skip = (page - 1) * take;
        const where = { lst_category_id: cat_id, lst_status: ListingStatus.ACTIVE, ...excludeClaimedBuyNowWhere, ...notDeletedWhere };
        const [listings, count] = await queryHandler(() =>
            prisma.$transaction([
                prisma.listings.findMany({
                    where,
                    select: listingSelect,
                    take,
                    skip,
                    orderBy: { lst_created_at: "desc" },
                }),
                prisma.listings.count({ where }),
            ])
        );
        return { listings, count, page, take };
    };

    findFeatured = async () => {
        return queryHandler(() =>
            prisma.listings.findMany({
                where: { lst_is_featured: true, lst_status: ListingStatus.ACTIVE, ...excludeClaimedBuyNowWhere, ...notDeletedWhere },
                select: listingSelect,
                take: 10,
                orderBy: { lst_updated_at: "desc" },
            })
        );
    };

    incrementViewCount = async (lst_id: string) => {
        return queryHandler(() =>
            prisma.listings.update({
                where: { lst_id },
                data: { lst_view_count: { increment: 1 } },
            })
        );
    };

    // Vehicle details methods
    createVehicleDetails = async (listing_id: string, data: {
        fuel_type?: FuelType;
        transmission?: TransmissionType;
        body_type?: BodyType;
        ownership?: OwnershipType;
        year?: number;
        kilometers?: number;
    }) => {
        return queryHandler(() =>
            prisma.listing_vehicle_details.create({
                data: {
                    lvd_listing_id: listing_id,
                    lvd_fuel_type: data.fuel_type,
                    lvd_transmission: data.transmission,
                    lvd_body_type: data.body_type,
                    lvd_ownership: data.ownership,
                    lvd_year: data.year,
                    lvd_kilometers: data.kilometers,
                },
            })
        );
    };

    updateVehicleDetails = async (listing_id: string, data: {
        fuel_type?: FuelType;
        transmission?: TransmissionType;
        body_type?: BodyType;
        ownership?: OwnershipType;
        year?: number;
        kilometers?: number;
    }) => {
        return queryHandler(() =>
            prisma.listing_vehicle_details.upsert({
                where: { lvd_listing_id: listing_id },
                create: {
                    lvd_listing_id: listing_id,
                    lvd_fuel_type: data.fuel_type,
                    lvd_transmission: data.transmission,
                    lvd_body_type: data.body_type,
                    lvd_ownership: data.ownership,
                    lvd_year: data.year,
                    lvd_kilometers: data.kilometers,
                },
                update: {
                    lvd_fuel_type: data.fuel_type,
                    lvd_transmission: data.transmission,
                    lvd_body_type: data.body_type,
                    lvd_ownership: data.ownership,
                    lvd_year: data.year,
                    lvd_kilometers: data.kilometers,
                },
            })
        );
    };

    /**
     * Closes an auction and restores votes to all participating bidders.
     * Sets listing status (SOLD, EXPIRED, CANCELLED, ...), closes all active engagements,
     * and increments sub_remaining_uses for each affected subscription.
     */
    closeAuction = async (listing_id: string, new_status: Exclude<ListingStatus, "ACTIVE">) => {
        return queryHandler(async () => {
            return await prisma.$transaction(async (tx) => {
                // Get the listing
                const listing = await tx.listings.findUnique({
                    where: { lst_id: listing_id },
                });

                if (!listing) throw new Error("LISTING_NOT_FOUND");
                if (listing.lst_type !== "AUCTION") throw new Error("LISTING_NOT_AUCTION");
                if (listing.lst_status !== "ACTIVE") throw new Error("LISTING_NOT_ACTIVE");

                // Ended normally (SOLD / EXPIRED) → the highest bidder keeps their slot;
                // a CANCELLED auction has no winner, so every bidder gets their slot back
                const engagementsClosed = await this.releaseEngagements(
                    tx,
                    listing_id,
                    new_status !== "CANCELLED"
                );

                // Update listing status
                const updatedListing = await tx.listings.update({
                    where: { lst_id: listing_id },
                    data: { lst_status: new_status },
                    select: listingSelect,
                });

                return {
                    listing: updatedListing,
                    engagements_closed: engagementsClosed,
                };
            });
        });
    };

    /**
     * Auto-closes any active auctions whose end time has passed,
     * restoring engagement slots to the participating users.
     */
    closeExpiredAuctions = async () => {
        return queryHandler(async () => {
            const expired = await prisma.listings.findMany({
                where: {
                    lst_type: ListingType.AUCTION,
                    lst_status: ListingStatus.ACTIVE,
                    lst_auction_end: { lt: new Date() },
                },
                select: { lst_id: true },
            });

            let closed = 0;
            for (const listing of expired) {
                try {
                    await this.closeAuction(listing.lst_id, "EXPIRED");
                    closed++;
                } catch {
                    // Ignore failures for individual listings
                }
            }
            return closed;
        });
    };

    /**
     * Find all auctions with pagination and filters (Admin)
     */
    findAllAuctions = async (query: {
        page?: string;
        page_size?: string;
        search?: string;
        status?: string;
        category?: string;
    }) => {
        const page = Number(query.page || "1");
        const take = Number(query.page_size || "10");
        const skip = (page - 1) * take;

        const where: any = {
            lst_type: ListingType.AUCTION,
            //      lst_auction_end: {
            //   gt: new Date(),
            // },
        };

        // Status filter (admin can see all statuses)
        if (query.status) {
            where.lst_status = query.status as ListingStatus;
        }

        if (query.search) {
            where.OR = [
                { lst_title: { contains: query.search } },
                { lst_description: { contains: query.search } },
            ];
        }

        if (query.category) {
            where.lst_category_id = query.category;
        }

        const [auctions, count] = await queryHandler(() =>
            prisma.$transaction([
                prisma.listings.findMany({
                    where,
                    select: {
                        ...listingSelect,
                        _count: {
                            select: {
                                bids: true,
                                engagements: true,
                            },
                        },
                    },
                    take,
                    skip,
                    orderBy: { lst_updated_at: "desc" },
                }),
                prisma.listings.count({ where }),
            ])
        );

        return { auctions, count, page, take };
    };

    /**
     * Get auction details with all participants/bidders (Admin)
     */
    findAuctionWithParticipants = async (lst_id: string) => {
        return queryHandler(async () => {
            const auction = await prisma.listings.findUnique({
                where: { lst_id },
                select: {
                    ...listingSelect,
                    bids: {
                        select: {
                            bid_id: true,
                            bid_amount: true,
                            bid_created_at: true,
                            bidder: {
                                select: {
                                    user_id: true,
                                    user_full_name: true,
                                    user_email: true,
                                    user_primary_phone: true,
                                    user_profile_image_file_id: true,
                                },
                            },
                        },
                        orderBy: { bid_amount: "desc" },
                    },
                    engagements: {
                        select: {
                            eng_id: true,
                            eng_status: true,
                            eng_created_at: true,
                            eng_closed_at: true,
                            user: {
                                select: {
                                    user_id: true,
                                    user_full_name: true,
                                    user_email: true,
                                    user_primary_phone: true,
                                    user_profile_image_file_id: true,
                                },
                            },
                        },
                        orderBy: { eng_created_at: "desc" },
                    },
                },
            });

            return auction;
        });
    };

    /**
     * Find all BUY_NOW listings with pagination and filters (Admin)
     */
    findAllBuyNow = async (query: {
        page?: string;
        page_size?: string;
        search?: string;
        status?: string;
        category?: string;
    }) => {
        const page = Number(query.page || "1");
        const take = Number(query.page_size || "10");
        const skip = (page - 1) * take;

        const where: any = {
            lst_type: ListingType.BUY_NOW,
        };

        if (query.status) {
            where.lst_status = query.status as ListingStatus;
        }

        if (query.search) {
            where.OR = [
                { lst_title: { contains: query.search } },
                { lst_description: { contains: query.search } },
            ];
        }

        if (query.category) {
            where.lst_category_id = query.category;
        }

        const [buy_now_listings, count] = await queryHandler(() =>
            prisma.$transaction([
                prisma.listings.findMany({
                    where,
                    select: listingSelect,
                    take,
                    skip,
                    orderBy: { lst_created_at: "desc" },
                }),
                prisma.listings.count({ where }),
            ])
        );

        return { buy_now_listings, count, page, take };
    };

    /**
     * Get BUY_NOW listing details by ID (Admin)
     */
    findBuyNowById = async (lst_id: string) => {
        return queryHandler(async () => {
            const buyer = {
                select: {
                    user_id: true,
                    user_full_name: true,
                    user_email: true,
                    user_primary_phone: true,
                    user_profile_image_file_id: true,
                },
            };
            const listing = await prisma.listings.findUnique({
                where: { lst_id },
                select: {
                    ...listingSelect,
                    // Buy Now requests (orders), newest first — the Buy Now equivalent of bids
                    orders: {
                        select: {
                            ord_id: true,
                            ord_amount: true,
                            ord_status: true,
                            ord_created_at: true,
                            buyer,
                        },
                        orderBy: { ord_created_at: "desc" },
                    },
                    engagements: {
                        select: {
                            eng_id: true,
                            eng_status: true,
                            eng_created_at: true,
                            eng_closed_at: true,
                            user: buyer,
                        },
                        orderBy: { eng_created_at: "desc" },
                    },
                },
            });
            return listing;
        });
    };
}

export default ListingRepository;
