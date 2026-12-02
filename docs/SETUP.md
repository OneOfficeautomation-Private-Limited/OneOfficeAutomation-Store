# Setting up store.oneofficeautomation.com on the Hostinger VPS

These steps need you (accounts, DNS and the server's root login). They change nothing of the main website.

## 1. DNS in Hostinger hPanel

Domains > `oneofficeautomation.com` > DNS / Nameservers > Manage DNS records: an **A** record `store` pointing at the VPS IP
address (the same as the main site's `@` record). Check from your PC: `nslookup store.oneofficeautomation.com`.

## 2. On the VPS (root, once)

```
git clone https://github.com/OneOfficeautomation-Private-Limited/OneOfficeAutomation-Store
cd OneOfficeAutomation-Store/deploy/vps
sudo bash setup-portals.sh store
sudo certbot --nginx -d store.oneofficeautomation.com
```

Later changes to the setup: `git pull` in that folder and run `setup-portals.sh store` again (it only adds what is missing).

## 3. GitHub secrets (OneOfficeAutomation-Store > Settings > Secrets and variables > Actions)

The same values as the main website's deploy secrets (the same server and `deploy` user):

| Secret | Value |
|---|---|
| `VPS_HOST` | the server's IP address or host name |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | the private deploy key (the main site's, or a new one added to `/home/deploy/.ssh/authorized_keys`) |
| `VPS_KNOWN_HOSTS` | output of `ssh-keyscan -p 22 <VPS_HOST>` |
| `VPS_PORT` | only if SSH is not on port 22 |

## 4. First deployment and the first administrator

The store is a Node app (PM2 process `ooa-portal-store` on `127.0.0.1:3102`, behind nginx) with its own
MySQL database `ooa_store` and database user. What it holds and how the catalogue is signed: `apps/store/README.md`.

1. Actions > **Deploy store** > Run workflow (`deploy`). After that it runs on every change to `apps/store` or
   `packages/portal-core`.
2. Create the first administrator at https://store.oneofficeautomation.com/setup with `STORE_SETUP_TOKEN` from
   `/srv/portals/store/shared/store.env`, then delete that line and reload:
   ```
   sudo -u deploy pm2 reload ooa-portal-store --update-env
   ```
3. Sign in. Invite the reviewers with the **Store reviewer** role (**Setup > People and their roles**), add the staff
   who publish as members of the **ONEOFFICEAUTOMATION** publisher (its page > Manage; administrators publish for it
   anyway), check the categories and licences under **Setup > Lists**, and add the publisher's toolkit key there if
   ONEOFFICEAUTOMATION publishes toolkits.
4. When templates are approved: **Review > Signed template catalogue**, download the folder, sign it on the vendor PC
   (`ooa release templates ...`), upload `templates.json`. The product reads it from
   `https://store.oneofficeautomation.com/catalogue/templates.json` (Settings > General > Template catalogue).

### Mail

Edit `/srv/portals/store/shared/store.env` as root and reload as in step 2.

- **Out:** `SMTP_URL=smtps://<user>:<password>@<smtp host>:465` (an `@` in the user name is written `%40`) and
  `MAIL_FROM`. Use the mailbox of the domain (for example `store@oneofficeautomation.com`) from the hosting panel's
  e-mail settings. Without `SMTP_URL` nothing is sent: messages are written to the log (`pm2 logs ooa-portal-store`).

### Sign in with Google or GitHub (optional)

- **Google:** Google Cloud console > APIs & Services > Credentials > Create OAuth client ID (Web application).
  Authorised redirect URI: `https://store.oneofficeautomation.com/oauth/google/callback`. Put the ID and secret in
  `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
- **GitHub:** organisation Settings > Developer settings > OAuth Apps > New. Homepage
  `https://store.oneofficeautomation.com`, callback `https://store.oneofficeautomation.com/oauth/github/callback`.
  Put the values in `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

Only e-mail addresses the provider has confirmed are accepted.

### Backups and going back

- Database: `/srv/portals/store/backups` (before every deployment and nightly, the 14 newest kept). By hand:
  `sudo -u deploy /srv/portals/bin/backup-db.sh store manual`.
- Uploaded files and the signed catalogue: `/srv/portals/store/shared/data`. Copy both folders off the server regularly.
- Earlier release: Actions > Deploy store > Run workflow > `rollback`, or on the server
  `sudo -u deploy /srv/portals/bin/rollback-node.sh store [release]`. The database stays as it is (new tables and
  columns do not stop an older release). To go back to a backup as well:
  ```
  sudo -u deploy pm2 stop ooa-portal-store
  gunzip -c /srv/portals/store/backups/<file>.sql.gz | sudo mysql ooa_store
  sudo -u deploy pm2 start ooa-portal-store
  ```
