export const resources = {
    numbers: 'hvn_numbers',
    sales: 'hvn_sales',
    prebookings: 'hvn_prebookings',
    deletedNumbers: 'hvn_deleted_numbers',
    dealerPurchases: 'hvn_dealer_purchases',
    dealerSales: 'hvn_dealer_sales',
    dealerDeletes: 'hvn_dealer_deletes',
    dealers: 'hvn_dealers',
    salesVendors: 'hvn_sales_vendors',
    salesPayments: 'hvn_sales_payments',
    dealerPayments: 'hvn_dealer_payments',
    basic: 'hvn_basic',
    premium: 'hvn_premium',
    basicPremiumVendors: 'hvn_basic_premium_vendors',
    basicPremiumSales: 'hvn_basic_premium_sales',
    basicPremiumDeletes: 'hvn_basic_premium_deletes',
    basicPremiumPayments: 'hvn_basic_premium_payments',
    reminders: 'hvn_reminders',
    activities: 'hvn_activities',
    users: 'hvn_users',
} as const;

export type Resource = keyof typeof resources;

export function isResource(value: unknown): value is Resource {
    return typeof value === 'string' && Object.hasOwnProperty.call(resources, value);
}

export const indexedFields: Partial<Record<Resource, Record<string, string>>> = {
    numbers: { 'mobile': 'mobile', 'assignedTo': 'assigned_name', 'status': 'record_status' },
    sales: { 'mobile': 'mobile', 'originalNumberData.assignedTo': 'original_assigned_name' },
    prebookings: { 'mobile': 'mobile', 'originalNumberData.assignedTo': 'original_assigned_name' },
    deletedNumbers: { 'mobile': 'mobile', 'originalNumberData.assignedTo': 'original_assigned_name' },
    dealerPurchases: { 'mobile': 'mobile', 'createdBy': 'creator_id' },
    dealerSales: { 'createdBy': 'creator_id' },
    dealerDeletes: { 'deletedBy': 'deleted_by' },
    salesPayments: { 'createdBy': 'creator_id' },
    dealerPayments: { 'createdBy': 'creator_id' },
    basic: { 'mobile': 'mobile', 'createdBy': 'creator_id' },
    premium: { 'mobile': 'mobile', 'createdBy': 'creator_id' },
    basicPremiumSales: { 'createdBy': 'creator_id' },
    basicPremiumDeletes: { 'createdBy': 'creator_id' },
    basicPremiumPayments: { 'createdBy': 'creator_id' },
    reminders: { 'status': 'record_status' },
    activities: { 'notificationStatus': 'queue_status' },
    users: { email: 'login_email', telegramUsername: 'telegram_name' },
};
