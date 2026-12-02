# Scheduling a sale

Set a start, optionally an end, and the app runs it.

## Times are your store's

Everything is shown and entered in your store's timezone, which the app displays on every
scheduling field so it is never a guess.

That is the time zone in your Shopify settings (**Settings > General**), read from Shopify
when you open the app and again when you save a schedule. If Shopify can't be asked just
then, the campaign editor says so and won't take a date until it can.

If you change your store's time zone in Shopify, nothing you scheduled moves by itself, but
a sale set for 9:00 may now fall at a different time on your new clock. Home lists each
campaign that does, and its page lets you choose: keep the time you set, now on your new
clock, or keep the new time.

## Large or deep sales are confirmed when you schedule them

When a campaign writes more prices, or moves a price further, than your typed-confirmation
settings allow (**Settings**, 1,000 prices and 50% unless you changed them), the Apply button
asks you to type *apply*. A price in a market or wholesale catalogue counts toward how far a
price moves, against its own baseline there, as a base price does. The scheduler starts a sale with nobody there to ask, so the
question comes when you save the dates instead, and again when you change them if the sale
has grown since. Your
confirmation is kept with the campaign: who gave it, when, and what the sale reached then.

When the start comes, the sale runs if it still reaches no further than that: no more than a
tenth more prices, and no price moved further than the largest change you confirmed. A sale
whose scope has grown past that, because its segment was edited or products were added, is
not started. The campaign reads **Scheduled — couldn't start** and says what grew. Move its
dates and type *apply* when asked, or apply it by hand.

## The revert buffer

A sale ending at midnight starts reverting slightly *before* midnight — five minutes by
default.

That is deliberate. Writing prices across a large catalogue takes time, and starting the
revert exactly at the advertised end leaves sale prices live for minutes after the sale is
over. Merchants get complaints about that, and they are right to.

Adjust the buffer per campaign if your catalogue is large enough to need longer.

## Applying a scheduled sale by hand

Apply runs a campaign now, whatever its dates say. If its end is still ahead, before the
window or inside it, the sale keeps that end and the schedule reverts it then. If its window
has already ended, as for a sale that finished last month, applying it clears those old dates
first, as **Unschedule** does, and it runs until you revert it. The Apply dialog says which
before you press it.

## Starting early, and windows shorter than the run

A large campaign's prices go live when its apply finishes, which on a big catalogue can be
twenty minutes after the start. Tick **Start early** under the dates and Anchor begins
applying ahead of the start, by how long this store's own runs have taken for that many
prices. The prices are then live at the time you advertised, and some products show the
sale price a few minutes early. Until the store has finished a couple of runs to measure,
it starts at its start time, and the campaign's page says so.

If a window is shorter than applying and reverting is likely to take on this store, the
campaign's page says so on its Schedule card, with the numbers. It is still saved: you may
know something the estimate doesn't.

## Repeating a sale

Under the dates, **Repeats** turns the sale you typed into the first of a series:

- **Every week**, on the days you tick. The first sale's day must be one of them.
- **Every month, on the same day** as the first sale. On the 29th, 30th or 31st, a shorter
  month uses its last day, so the sale still runs every month.
- **Every few days**, every 1 to 366 days from the first sale.

Each sale starts and ends at the times you typed, on your store's clock, even across a
daylight-saving change: a 09:00 sale is at 09:00 in both summer and winter. Each one must
end before the next starts. **Repeat until** is the last day a sale may start; leave it
blank to repeat until you unschedule the campaign.

The campaign runs one sale at a time. When a sale ends, the campaign is scheduled for the
next one by itself, within a minute. Each sale is its own run in the history, so you can
see what every one wrote and revert one on its own. Reverting a sale by hand ends that
sale only; the next one still comes. To stop repeating, unschedule the campaign.

The campaign's **Overview** lists the sales in the next 60 days. **Skip** one and it won't
run, and the one after it moves up; **Don't skip** puts it back. The **Preview** tab shows
what the next sale writes. Every sale prices from your baselines with the same rule, so
each one writes the same prices unless your baselines change in between.

**Edit dates** on a repeating campaign moves the next sale, and the series keeps repeating
the same way from it.

## What happens if the app is down at the moment it should start

It starts when the app recovers. Scheduled runs are due-based, not moment-based: the
scheduler asks "what should have started by now", not "what starts exactly now".

The same applies to reverts, which is the more important half.

A repeating sale whose whole window passed while the app was down is not started late: the
campaign moves on to the next sale and says, in its history, which one it missed.

## Seeing it in context

The **calendar** shows every scheduled campaign, which ones overlap, and how many products
they share. Clicking a day opens the wizard already dated to it.
