import {pool} from '../server/database.js';
import {createPricingService} from './service.js';

/** Shared pricing service backed by the application database. */
export const getRecommendation = createPricingService(pool);
