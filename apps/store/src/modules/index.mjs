// The parts of the store. The app orders them by what each depends on.
import { accountsModule } from './accounts.mjs';
import { publishersModule } from './publishers.mjs';
import { itemsModule } from './items.mjs';
import { reviewModule } from './review.mjs';
import { peopleModule } from './people.mjs';
import { verifyModule } from './verify.mjs';
import { companyModule } from './company.mjs';
import { ratingsModule } from './ratings.mjs';
import { collectionsModule } from './collections.mjs';
import { adminModule } from '@ooa-portals/portal-core/modules/admin.mjs';
import { createSsoModule } from '@ooa-portals/portal-core/modules/sso.mjs';
import { accessModule } from '@ooa-portals/portal-core/modules/access.mjs';

// Single sign-on first: when it is on, its routes answer /signin and the password pages before accounts does.
const ssoModule = createSsoModule({ status: 'active', audience: 'member', roles: ['member'] });

export const modules = [ssoModule, accountsModule, peopleModule, publishersModule, itemsModule, reviewModule, verifyModule, companyModule, ratingsModule, collectionsModule, adminModule, accessModule];
