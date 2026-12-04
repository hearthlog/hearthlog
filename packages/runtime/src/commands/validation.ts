import type { ExtendedAppEvent } from '../event/types.js';
import { tenant } from '@hearthlog/contracts/tenant/config';
import {
    CommandValidationError,
    eventApprovalError,
    validateCommandEventsFor,
} from './validate-core.js';

export { CommandValidationError, eventApprovalError };

export function validateCommandEvents(events: ExtendedAppEvent[]): void {
    validateCommandEventsFor(events, {
        features: tenant.features as ReadonlySet<string>,
        dynamicEntities: Boolean(tenant.dynamicEntities),
    });
}
