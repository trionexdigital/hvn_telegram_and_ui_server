import { isDeepStrictEqual } from 'node:util';
import type { User } from '../shared/types/data';
import type { Resource } from './resources';
import { DocumentData, Timestamp, fieldAt } from './values';

const everyone = new Set<Resource>(['users', 'activities', 'salesVendors', 'dealers', 'basicPremiumVendors']);
const original = new Set<Resource>(['sales', 'deletedNumbers', 'prebookings']);
const owned = new Set<Resource>(['dealerPurchases','dealerSales','salesPayments','dealerPayments',
    'basic','premium','basicPremiumSales','basicPremiumDeletes','basicPremiumPayments']);
const directories = new Set<Resource>(['dealers', 'salesVendors', 'basicPremiumVendors']);

export const activityGroups = ['ACTIVITY', 'INVENTORY', 'SALES', 'PREBOOKING', 'USERS', 'GLOBAL_HISTORY',
    'PARTNERS', 'POSTPAID_NUMBERS', 'SIM_LOCATIONS', 'DEALER_PURCHASES', 'BASIC_PREMIUM_NUMBERS',
    'WORK_REMINDERS', 'COCP', 'DELETED_NUMBERS', 'CATEGORIES'];

export function readFilter(actor: User, resource: Resource): readonly [string, '==' | 'array-contains', string] | undefined {
    if (actor.role === 'admin' || everyone.has(resource)) return;
    if (resource === 'numbers') return ['assignedTo', '==', actor.displayName];
    if (original.has(resource)) return ['originalNumberData.assignedTo', '==', actor.displayName];
    if (resource === 'reminders') return ['assignedTo', 'array-contains', actor.displayName];
    if (resource === 'dealerDeletes') return ['deletedBy', '==', actor.displayName];
    if (owned.has(resource)) return ['createdBy', '==', actor.uid];
    throw new Error('Unknown resource access policy.');
}

export function canRead(actor: User, resource: Resource, record: DocumentData) {
    const filter = readFilter(actor, resource);
    if (!filter) return true;
    const [field, operator, expected] = filter;
    const value = fieldAt(record, field);
    return operator === 'array-contains' ? Array.isArray(value) && value.includes(expected) : value === expected;
}

const isMobile = (value: unknown) => typeof value === 'string' && /^\d{10}$/.test(value);
const optionalDate = (value: unknown) => value == null || value instanceof Timestamp;
const validNumber = (value: DocumentData) => isMobile(value.mobile) &&
    [value.checkInDate, value.safeCustodyDate, value.unsafeCustodyDate, value.billDate, value.rtpDate].every(optionalDate);
const validOwnership = (value: DocumentData) => value.ownershipType === 'Individual' && (value.partnerName ?? '') === '' ||
    value.ownershipType === 'Partnership' && typeof value.partnerName === 'string' && value.partnerName.trim().length > 0 && value.partnerName.length <= 120;
const validStatus = (value: DocumentData) => value.status === 'RTP' && value.rtpDate == null ||
    value.status === 'Non-RTP' && value.rtpDate instanceof Timestamp;
const billingReminder = (value: DocumentData, id: string) => value.kind === 'postpaid-bill' ||
    id.startsWith('postpaid-bill-') || String(value.taskId ?? '').startsWith('postpaid-bill-');
const validReminder = (value: DocumentData) => typeof value.taskName === 'string' && value.taskName.trim().length > 0 &&
    Array.isArray(value.assignedTo) && value.assignedTo.every((name: unknown) => typeof name === 'string') &&
    value.dueDate instanceof Timestamp && ['Pending','Done'].includes(value.status) && typeof (value.accountName ?? '') === 'string';
const has = (value: DocumentData, field: string) => Object.prototype.hasOwnProperty.call(value, field);
const nonnegative = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function canWrite(actor: User, resource: Resource, id: string, before: DocumentData | undefined, after?: DocumentData) {
    const admin = actor.role === 'admin';
    const creating = before === undefined;
    const readable = !!before && canRead(actor, resource, before);
    if (resource === 'users') return false;
    if (!after) {
        if (!before) return false;
        if (resource === 'sales') return false;
        if (resource === 'reminders') return admin && before.status === 'Done';
        if (resource === 'activities') return admin && !/^postpaid-(operation|daily|due)-/.test(id);
        if (['numbers','prebookings','dealerPurchases','basic','premium'].includes(resource)) return readable;
        return admin;
    }

    const newOwner = after.createdBy === actor.uid;
    const unchanged = (...fields: string[]) => fields.every(field => isDeepStrictEqual(fieldAt(before, field), fieldAt(after, field)));
    if (directories.has(resource)) return admin && typeof after.name === 'string' && after.name.trim().length > 0;
    if (resource === 'numbers') {
        if (!validNumber(after)) return false;
        if (creating) return validOwnership(after) && (admin || newOwner || canRead(actor, resource, after));
        return (unchanged('ownershipType', 'partnerName') || validOwnership(after)) &&
            (unchanged('status', 'rtpDate') || validStatus(after)) &&
            (admin || readable && unchanged('assignedTo', 'createdBy', 'srNo'));
    }
    if (resource === 'prebookings') {
        return isMobile(after.mobile) && !!after.originalNumberData &&
            (creating ? newOwner && canRead(actor, resource, after)
                : admin || readable && unchanged('createdBy', 'originalNumberData.assignedTo'));
    }
    if (resource === 'sales') {
        // Sale creation and cancellation require the dedicated inventory transaction.
        return !creating && isMobile(after.mobile) && nonnegative(after.salePrice) &&
            unchanged('postpaidBilling') && (!has(before, 'postpaidBilling') || unchanged('mobile', 'originalNumberData')) &&
            (admin || readable && unchanged('createdBy', 'originalNumberData.assignedTo'));
    }
    if (resource === 'deletedNumbers') return admin && isMobile(after.mobile) && !!after.originalNumberData;
    if (resource === 'reminders') {
        if (!validReminder(after) || billingReminder(after, id) || (before && billingReminder(before, id))) return false;
        if (creating) return admin && newOwner;
        if (admin) return true;
        const editable = new Set(['status', 'notes', 'completionDate']);
        return readable && after.status === 'Done' &&
            [...new Set([...Object.keys(before), ...Object.keys(after)])].every(key => editable.has(key) || unchanged(key));
    }
    if (resource === 'activities') {
        const fields = new Set(['employeeName','action','groupName','createdBy','source','timestamp','srNo','description','notificationStatus']);
        return creating && newOwner && after.source === 'UI' && !id.startsWith('postpaid-') &&
            after.timestamp instanceof Timestamp && typeof after.action === 'string' && !!after.action.trim() &&
            typeof after.description === 'string' && activityGroups.includes(after.groupName ?? 'ACTIVITY') &&
            (after.notificationStatus === undefined || after.notificationStatus === 'Pending') &&
            Object.keys(after).every(key => fields.has(key));
    }
    if (resource === 'dealerPurchases') {
        return isMobile(after.mobile) && nonnegative(after.price) &&
            (creating ? newOwner : admin || readable && unchanged('createdBy'));
    }
    if (resource === 'basic' || resource === 'premium') {
        return validNumber(after) && (creating ? newOwner : admin || readable && unchanged('createdBy'));
    }
    if (['salesPayments','dealerPayments','basicPremiumPayments'].includes(resource)) {
        return nonnegative(after.amount) && after.paymentDate instanceof Timestamp && typeof after.vendorName === 'string' &&
            (creating ? newOwner : admin);
    }
    if (resource === 'dealerSales' || resource === 'basicPremiumSales') {
        return isMobile(after.mobile) && nonnegative(after.salePrice) && (admin || creating && newOwner);
    }
    return admin && (resource === 'dealerDeletes' || resource === 'basicPremiumDeletes');
}
