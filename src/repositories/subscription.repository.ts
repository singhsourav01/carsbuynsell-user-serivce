import { Prisma, SubscriptionStatus } from "@prisma/client";
import prisma from "../configs/prisma.config";
import {
    engagementSelect,
    liveEngagementsWhere,
    subscriptionSelect,
    SELL_PLAN_ID,
    SUBSCRIPTION_LIMIT,
} from "../constants/subscription.constant";
import { queryHandler } from "../utils/helper";

type DbClient = typeof prisma | Prisma.TransactionClient;

/** Number of slots a user currently occupies (auctions they're in that are still running). */
export const countUsedSlots = (user_id: string, db: DbClient = prisma) =>
    db.engagements.count({ where: liveEngagementsWhere(user_id) });

/** The user's live (active, unexpired, non-sell) subscriptions, oldest first. */
export const findLiveSubscriptions = (user_id: string, db: DbClient = prisma) =>
    db.subscriptions.findMany({
        where: {
            sub_user_id: user_id,
            sub_status: SubscriptionStatus.ACTIVE,
            sub_expires_at: { gt: new Date() },
            sub_plan_id: { not: SELL_PLAN_ID },
        },
        orderBy: { sub_created_at: "asc" },
        select: { sub_id: true },
    });

/**
 * Slot state across all of the user's live subscriptions. Each subscription
 * brings SUBSCRIPTION_LIMIT slots, so buying another subscription (allowed once
 * every slot is in use) adds that many. With a single subscription this is
 * exactly "3 slots total".
 *  - pick: the subscription a new engagement should be attached to — the oldest
 *    one that still has a free slot.
 */
export const getSlotState = async (user_id: string, db: DbClient = prisma) => {
    const subs = await findLiveSubscriptions(user_id, db);
    const used = await countUsedSlots(user_id, db);
    const usedPerSub = await Promise.all(
        subs.map((s) =>
            db.engagements.count({
                where: { ...liveEngagementsWhere(user_id), eng_subscription_id: s.sub_id },
            })
        )
    );
    const total = subs.length * SUBSCRIPTION_LIMIT;
    const available = Math.max(0, total - used);
    const freeIdx = usedPerSub.findIndex((n) => n < SUBSCRIPTION_LIMIT);
    const pick = subs.length === 0 ? null : subs[freeIdx >= 0 ? freeIdx : subs.length - 1];
    return { subs, usedPerSub, used, total, available, pick };
};

/**
 * Writes the real free-slot count onto the user's active subscriptions so the
 * stored sub_remaining_uses (shown in the admin panel) always matches reality.
 */
export const syncRemainingUses = async (user_id: string, db: DbClient = prisma) => {
    const { subs, usedPerSub, used, total, available } = await getSlotState(user_id, db);
    for (let i = 0; i < subs.length; i++) {
        await db.subscriptions.update({
            where: { sub_id: subs[i].sub_id },
            data: { sub_remaining_uses: Math.max(0, SUBSCRIPTION_LIMIT - usedPerSub[i]) },
        });
    }
    return { used, available, total };
};

class SubscriptionRepository {
    findPlans = async () => {
        return queryHandler(() =>
            prisma.subscription_plans.findMany({
                where: { sp_is_active: true },
                orderBy: { sp_price: "asc" },
            })
        );
    };

    findPlanById = async (sp_id: string) => {
        return queryHandler(() =>
            prisma.subscription_plans.findUnique({ where: { sp_id } })
        );
    };

    /**
     * Finds an active subscription for a user with available engagement slots.
     * Prioritizes subscriptions with remaining uses, ordered by newest first.
     */
    findActiveByUserId = async (user_id: string) => {
        return queryHandler(async () => {
            // Find subscription with available slots (sub_remaining_uses > 0)
            // Order by created_at DESC to get the newest subscription first
            const subscription = await prisma.subscriptions.findFirst({
                where: {
                    sub_user_id: user_id,
                    sub_status: SubscriptionStatus.ACTIVE,
                    sub_expires_at: { gt: new Date() },
                    sub_remaining_uses: { gt: 0 }, // Only subscriptions with available slots
                    sub_plan_id: { not: SELL_PLAN_ID },
                },
                select: subscriptionSelect,
                orderBy: { sub_created_at: "desc" }, // Newest first
            });

            return subscription;
        });
    };

    /**
     * Finds active subscription regardless of remaining uses.
     * Used for checking if user has any active subscription (e.g. Buy Now).
     * Prefers the subscription with the most free slots.
     */
    findActiveSubscriptionAny = async (user_id: string) => {
        return queryHandler(() =>
            prisma.subscriptions.findFirst({
                where: {
                    sub_user_id: user_id,
                    sub_status: SubscriptionStatus.ACTIVE,
                    sub_expires_at: { gt: new Date() },
                    sub_plan_id: { not: SELL_PLAN_ID },
                },
                select: subscriptionSelect,
                orderBy: [{ sub_remaining_uses: "desc" }, { sub_created_at: "desc" }],
            })
        );
    };

    /** Auctions currently occupying the user's slots. */
    findActiveEngagements = async (user_id: string) => {
        return queryHandler(() =>
            prisma.engagements.findMany({
                where: liveEngagementsWhere(user_id),
                select: {
                    ...engagementSelect,
                    listing: { select: { lst_title: true, lst_auction_end: true } },
                },
                orderBy: { eng_created_at: "desc" },
            })
        );
    };

    /** Recomputes and stores the user's free slots; returns { used, available }. */
    syncSlots = async (user_id: string) => {
        return queryHandler(() => syncRemainingUses(user_id));
    };

    /**
     * Checks if a user can purchase a (new) subscription: when they have no live
     * subscription, or every slot of the ones they have is in use (engaged in
     * auctions / Buy Now). While a free slot remains there is no need to buy.
     */
    canPurchaseSubscription = async (user_id: string) => {
        return queryHandler(async () => {
            const { subs, available } = await getSlotState(user_id);
            return subs.length === 0 || available === 0;
        });
    };

    findByRazorpayOrderId = async (razorpay_order_id: string) => {
        return queryHandler(() =>
            prisma.subscriptions.findUnique({
                where: { sub_razorpay_order_id: razorpay_order_id },
                include: { plan: true },
            })
        );
    };

    /** Creates a PENDING subscription when Razorpay order is first created. */
    createPendingSubscription = async (
        user_id: string,
        plan_id: string,
        razorpay_order_id: string,
        expires_at: Date
    ) => {
        return queryHandler(() =>
            prisma.subscriptions.create({
                data: {
                    sub_user_id: user_id,
                    sub_plan_id: plan_id,
                    sub_status: SubscriptionStatus.CANCELLED, // Not active until payment verified
                    sub_expires_at: expires_at,
                    sub_remaining_uses: SUBSCRIPTION_LIMIT,
                    sub_razorpay_order_id: razorpay_order_id,
                },
                select: subscriptionSelect,
            })
        );
    };

    /** Activates a subscription after Razorpay payment is verified. */
    activateSubscription = async (
        razorpay_order_id: string,
        razorpay_payment_id: string
    ) => {
        return queryHandler(() =>
            prisma.subscriptions.update({
                where: { sub_razorpay_order_id: razorpay_order_id },
                data: {
                    sub_status: SubscriptionStatus.ACTIVE,
                    sub_razorpay_payment_id: razorpay_payment_id,
                    sub_starts_at: new Date(),
                },
                select: subscriptionSelect,
            })
        );
    };

    /** Decrements remaining uses when a new engagement is created. */
    decrementUses = async (sub_id: string, current_uses: number) => {
        const new_uses = current_uses - 1;
        return queryHandler(() =>
            prisma.subscriptions.update({
                where: { sub_id },
                data: {
                    sub_remaining_uses: new_uses,
                },
            })
        );
    };

    /** Restores a use when an engagement is closed (auction ends). */
    incrementUses = async (sub_id: string) => {
        return queryHandler(() =>
            prisma.subscriptions.update({
                where: { sub_id },
                data: {
                    sub_remaining_uses: { increment: 1 },
                },
            })
        );
    };

    findAllForAdmin = async (page: number, take: number) => {
        const skip = (page - 1) * take;
        const [subscriptions, count] = await queryHandler(() =>
            prisma.$transaction([
                prisma.subscriptions.findMany({
                    select: subscriptionSelect,
                    take,
                    skip,
                    orderBy: { sub_created_at: "desc" },
                }),
                prisma.subscriptions.count(),
            ])
        );
        return { subscriptions, count, page, take };
    };
}

export default SubscriptionRepository;
