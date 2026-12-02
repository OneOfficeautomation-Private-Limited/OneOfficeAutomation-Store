// The parts of the store. The app orders them by what each depends on.
import { accountsModule } from './accounts.mjs';
import { publishersModule } from './publishers.mjs';
import { itemsModule } from './items.mjs';
import { reviewModule } from './review.mjs';
import { peopleModule } from './people.mjs';
import { adminModule } from '@ooa-portals/portal-core/modules/admin.mjs';

export const modules = [accountsModule, peopleModule, publishersModule, itemsModule, reviewModule, adminModule];
