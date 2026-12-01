import { EngagementStatus, ListingStatus, ListingType, SubscriptionStatus } from "@prisma/client";

export const SUBSCRIPTION_PRICE = 10000; // Fixed price in INR (rupees)
export const SUBSCRIPTION_LIMIT = 3;      // Max active vehicle engagements at a time
export const SELL_PLAN_ID = "sub_002";    // Vehicle listing fee plan - does not grant auction / buy now access

/**
 * Engagements that occupy a slot. Two kinds, both capped by SUBSCRIPTION_LIMIT:
 *  - AUCTION: the user has bid and the auction is still running (ACTIVE and not
 *    past its end time).
 *  - BUY_NOW: the user has requested the vehicle and the listing is still ACTIVE.
 * Slots are always counted from this — never from the stored sub_remaining_uses
 * counter — so they can't drift when listings are deleted, edited or closed.
 */
export const liveEngagementsWhere = (user_id: string) => ({
    eng_user_id: user_id,
    eng_status: EngagementStatus.ACTIVE,
    OR: [
        {
            eng_type: ListingType.AUCTION,
            listing: {
                lst_type: ListingType.AUCTION,
                lst_status: ListingStatus.ACTIVE,
                OR: [{ lst_auction_end: null }, { lst_auction_end: { gt: new Date() } }],
            },
        },
        {
            // Won auction: the winner's engagement stays ACTIVE after the auction
            // ends (losers' are closed), so the slot stays used for as long as the
            // subscription that won it is valid. A new subscription starts fresh.
            eng_type: ListingType.AUCTION,
            listing: {
                lst_type: ListingType.AUCTION,
                lst_status: { in: [ListingStatus.SOLD, ListingStatus.EXPIRED] },
            },
            subscription: {
                sub_status: SubscriptionStatus.ACTIVE,
                sub_expires_at: { gt: new Date() },
            },
        },
        {
            eng_type: ListingType.BUY_NOW,
            listing: {
                lst_type: ListingType.BUY_NOW,
                lst_status: ListingStatus.ACTIVE,
            },
        },
        {
            // Purchased Buy Now: the listing is SOLD, but the purchase keeps using
            // its slot for as long as the subscription that bought it is valid
            // (released if the order is cancelled / refunded).
            eng_type: ListingType.BUY_NOW,
            listing: {
                lst_type: ListingType.BUY_NOW,
                lst_status: ListingStatus.SOLD,
            },
            subscription: {
                sub_status: SubscriptionStatus.ACTIVE,
                sub_expires_at: { gt: new Date() },
            },
        },
    ],
});

export const SUBSCRIPTION_ERRORS = {
    PLAN_NOT_FOUND: "Subscription plan not found",
    SUBSCRIPTION_NOT_FOUND: "No active subscription found",
    ALREADY_SUBSCRIBED: "You already have an active subscription",
    PAYMENT_FAILED: "Payment verification failed",
    INVALID_SIGNATURE: "Invalid payment signature",
    USES_EXHAUSTED: "All 3 engagement slots are in use. Wait for an auction to end",
    ENGAGEMENT_LIMIT_REACHED: "All your slots are in use. Wait for an auction to end or purchase a new subscription",
    BUY_NOW_LIMIT_REACHED: "All your slots are in use (auctions and Buy Now requests). Wait for one to end or purchase a new subscription",
    PENDING_SUB_NOT_FOUND: "No pending subscription found for this order",
};

export const SUBSCRIPTION_RESPONSES = {
    PLANS_FETCHED: "Subscription plans fetched successfully",
    SUBSCRIPTION_PURCHASED: "Subscription purchased successfully",
    SUBSCRIPTION_FETCHED: "Subscription fetched successfully",
    ORDER_CREATED: "Razorpay order created successfully",
    PAYMENT_VERIFIED: "Payment verified and subscription activated",
};

export const subscriptionSelect = {
    sub_id: true,
    sub_user_id: true,
    sub_status: true,
    sub_starts_at: true,
    sub_expires_at: true,
    sub_remaining_uses: true,
    sub_razorpay_order_id: true,
    sub_razorpay_payment_id: true,
    sub_created_at: true,
    plan: {
        select: {
            sp_id: true,
            sp_name: true,
            sp_price: true,
            sp_duration: true,
            sp_description: true,
        },
    },
};

export const engagementSelect = {
    eng_id: true,
    eng_user_id: true,
    eng_subscription_id: true,
    eng_listing_id: true,
    eng_type: true,
    eng_status: true,
    eng_created_at: true,
    eng_closed_at: true,
};

