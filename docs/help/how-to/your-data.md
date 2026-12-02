# Exporting or deleting your data

**Settings → Your data** has two things: a download of everything Anchor keeps about your
store, and a danger zone for changes to the whole store at once.

## Download all data

One zip with:

| File | What it holds |
|---|---|
| `campaigns.json` | Every campaign as you defined it: rules, scope, schedule, markets and policies |
| `segments.json` | Every segment's filter, or the products it froze |
| `settings.json` | Guardrails, rounding, notification settings, your timezone and plan |
| `baselines.csv` | Every current baseline, as Prices → Baselines exports it |
| `runs.csv` | Every run: its campaign, what kind, how it ended and its counts |
| `activity.csv` | The activity log |
| `README.txt` | What each file is, and how many rows it holds |

Every price a run wrote is in that run's ledger. Export it from the campaign's **Runs** tab:
a long history can be more rows than one file holds. The download is recorded in the
activity log.

## The danger zone

Each action asks you to type a word first.

- **End every running campaign.** Reverts every campaign that is pricing your store, in
  the background. Each campaign's page shows how far it has got. A price somebody edited by
  hand in Shopify is kept, not written over. Scheduled campaigns still start at their time.
- **Recapture every baseline.** Opens Recapture baselines. Do this when your normal prices
  have changed, never while a sale is running. [What a baseline is](../concepts/baselines.md)
  explains why.
- **Delete Anchor's data for this store.** Deletes your campaigns with their runs and
  ledgers, your baselines, segments, settings and the activity log. Anchor stays installed
  on its plan, and your catalogue syncs again to capture fresh baselines from today's
  prices. This can't be undone, so download your data first if you may want it.

  It is refused while any campaign is still pricing your store or a run is writing. Deleting
  a running sale's baselines would leave its sale prices with nothing to revert to. End
  every running campaign first, wait for those runs to finish, then delete.
