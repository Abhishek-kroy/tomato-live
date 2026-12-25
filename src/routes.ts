import type { Route } from './app.js';
import { actorRoutes } from './actors/routes.js';
import { orderRoutes } from './orders/routes.js';
import { paymentRoutes } from './payments/routes.js';
import { riderRoutes } from './riders/routes.js';
import { trackingRoutes } from './tracking/routes.js';
import { supportRoutes } from './support/routes.js';

// Every HTTP module registers here.
export const routes: Route[] = [actorRoutes, orderRoutes, paymentRoutes, riderRoutes, trackingRoutes, supportRoutes];
