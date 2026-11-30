import { pool } from '../server/database.js'
import { createPricingService } from './service.js'

export const getRecommendation = createPricingService(pool)
