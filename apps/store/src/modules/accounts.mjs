// Accounts of the store: anyone may make an account (no approval) to download and report items; it is active once the
// e-mail address is confirmed. Publishing needs a publisher that a reviewer approved (publishers.mjs).
import { createAccountsModule } from '@ooa-portals/portal-core/modules/accounts.mjs';

export const accountsModule = createAccountsModule({
  approval: false,
  audience: 'member',
  roles: ['member'],
  askCompany: false,
  setupNext: 'Next: add reviewers under Setup > People, and check the categories under Lists.',
  signupIntro: () => 'An account is free. It lets you download templates and toolkits, report an item, and apply to publish.',
  extraRoles: [
    { code: 'store_reviewer', name: 'Store reviewer', audience: 'staff', shared: 'staff', description: 'Reviews publishers, versions and reports; publishes the signed catalogue.', grants: { 'admin.lists': 'all', 'audit.view': 'all' } },
  ],
});
