import { ServicePageFactory } from '../ServicePage';
import { createLiveDataPage } from './LiveDataPage';
import { createFaultCodesPage } from './FaultCodesPage';
import { createEcuInfoPage } from './EcuInfoPage';
import { createSessionPage } from './SessionPage';
import { createHealthCheckPage } from './HealthCheckPage';
import { createSystemInfoPage } from './SystemInfoPage';

/**
 * The service menu, in the order the buttons appear.
 *
 * This list is the whole registry: a new service function is a new file next to
 * these implementing ServicePage, and one line here.
 */
export const SERVICE_PAGES: ServicePageFactory[] = [
    createLiveDataPage,
    createFaultCodesPage,
    createEcuInfoPage,
    createSessionPage,
    createSystemInfoPage,
    createHealthCheckPage,
];
