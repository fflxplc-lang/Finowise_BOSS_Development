# Moving the test site's data from data.json to MySQL, and back

For test.freedomlifex.in (`/home/finowise-test`). Nothing here touches the live
site. Run each block as root on the server, one at a time, and stop at the first
block that does not end the way it says it should.

## What changes

The server keeps every rule it applies to a save. With `CRM_STORAGE=mysql` in
`app.env`, two things change:

- **Startup:** it loads the stores from MySQL instead of `data.json`.
- **Every save:** instead of rewriting the whole of `data.json`, it writes only
  the records that changed, in one transaction, with a line per record in
  `change_log` (who and what).

`data.json` is left exactly where it is, untouched, from the moment of the switch.
It is the fallback.

`/api/health` then shows `"storage":{"mode":"mysql","unsavedStores":0,…}`.
`unsavedStores` above 0 for more than a few seconds means MySQL is refusing
writes. Nothing is lost while that happens: the changes are held and retried.
But look at `journalctl -u finowise-test` for lines starting `mysql:`.

## 0. Before the day

1. The MySQL-capable build is deployed (still on data.json). `/api/health`
   shows `"storage":{"mode":"json"}`.
2. Reinstall the deploy script so that every deploy also backs up MySQL:

   ```bash
   bash /home/finowise-test/app/deploy/test-subdomain/install-autodeploy.sh
   ```

   (`install-autodeploy.sh` downloads `autodeploy.sh` from the repository's
   `main` branch, so this picks up the MySQL backup once `main` has it.)
3. A rehearsal import of a backup copy has PASSED (it has: 117 of 117 stores
   identical, 15-12-2026).

## 1. The switch (about a minute of downtime)

```bash
systemctl stop finowise-test
```

Back up everything, as the deploy script does:

```bash
cp -a /home/finowise-test/data /home/finowise-test/backups/$(date -u +%Y%m%d-%H%M%S)-before-mysql-switch
```

Copy the data into MySQL and check it. This must end with `PASSED`:

```bash
runuser -u finowise-test -- bash -c 'cd /home/finowise-test/app && set -a && . ../app.env && set +a && node scripts/mysql-import.js ../data/data.json'
```

Turn MySQL on and start:

```bash
echo 'CRM_STORAGE=mysql' >> /home/finowise-test/app.env && systemctl start finowise-test
```

Check the storage mode. Expect `"mode":"mysql"` and `"unsavedStores":0`:

```bash
sleep 5; curl -s http://127.0.0.1:$(sed -n 's/^PORT=//p' /home/finowise-test/app.env)/api/health; echo
```

Then sign in to the site and open a few clients, leads and tasks. Change one
thing and save it, then reload the page to see it stayed.

If anything is wrong at this point, do section 3 straight away. Nothing has been
saved to MySQL that matters yet, and `data.json` is as it was.

## 2. While it runs

- **Every deploy** dumps the database into its backup folder
  (`mysql-finowise_test.sql.gz` next to the copy of `data/`). If the dump fails,
  the deploy does not go ahead.
- **A failed deploy** is rolled back as before. It is never rolled back to a
  build that cannot read MySQL.

## 3. Going back to data.json

This takes everything saved since the switch back into a new `data.json`. The old
one is moved aside, not deleted.

```bash
systemctl stop finowise-test
```

```bash
runuser -u finowise-test -- bash -c 'cd /home/finowise-test/app && set -a && . ../app.env && set +a && node scripts/mysql-export.js ../data/data.json.from-mysql'
```

That must end with `PASSED`. Then put it in place and turn MySQL off:

```bash
cd /home/finowise-test/data && mv data.json data.json.before-mysql-$(date -u +%Y%m%d-%H%M%S) && mv data.json.from-mysql data.json && chown finowise-test:finowise-test data.json && sed -i '/^CRM_STORAGE=mysql$/d' /home/finowise-test/app.env && systemctl start finowise-test
```

Expect `"mode":"json"` this time:

```bash
sleep 5; curl -s http://127.0.0.1:$(sed -n 's/^PORT=//p' /home/finowise-test/app.env)/api/health; echo
```

## 4. Restoring MySQL from a backup

```bash
systemctl stop finowise-test
```

Pick the backup folder you want, then run this. It replaces the database's
contents with the dump:

```bash
gunzip -c /home/finowise-test/backups/<folder>/mysql-finowise_test.sql.gz | mysql finowise_test && systemctl start finowise-test
```
