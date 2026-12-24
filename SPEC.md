# The rules of the draw

Everything here is SHA-256, written as lowercase hex. Text is UTF-8. "Joined by |" means one | between the parts and none at the ends. Numbers in a text are written in base 10. "Sorted" means by the characters of the hex text, lowest first.

## nftools-giveaway-v1

What the data of a giveaway holds, by field name: `public_id`, `secret_commitment`, `entrants` (each with `entrant_hash` and `weight`, the number of entries), `manifest_hash`, `target_slot`, `block_slot`, `block_hash`, `block_time`, `frozen_at`, `winners_count`; after the draw also `secret_revealed`, `salt_revealed`, `picks`, `reroll_requests`.

1. **Secret.** 32 bytes, made before entries open. `secret_commitment` is the hash of the 32 bytes, not of their hex text.
2. **Entrant.** `entrant_hash` is the hash of the 32 salt bytes followed by the text `public_id:discord_user_id`.
3. **List.** Take the entrants with a weight above 0, sorted by `entrant_hash`. Write one line for each, `entrant_hash:weight`, and end every line, the last one too, with a line feed. `manifest_hash` is the hash of that text. An empty list is the empty text.
4. **Block.** `target_slot` is fixed when the list is closed. `block_slot` is the first Solana slot at or after it that has a block. `block_time` has to be later than `frozen_at`.
5. **Seed.** The hash of these seven parts joined by |: `nftools-giveaway-v1`, `public_id`, `manifest_hash`, `target_slot`, `block_slot`, `block_hash`, `secret_revealed`. The secret goes in as its hex text, 64 characters, not as the 32 bytes.
6. **Pick k**, counted from 0. Hash the text `seed:k` and read it as one 256-bit number. Take it modulo the sum of the weights of everybody who has not been picked before. Walk the sorted list without the people already picked, adding up the weights. The first entrant whose running sum is greater than the number is picked.
7. **Winners** are the picks 0 to `winners_count` - 1, or fewer when the list is shorter.
8. **Replacements.** Requests are drawn in the order of their `id`. Each takes the next `pick_count` numbers k after all picks so far, or fewer when nobody is left. Nobody who was ever picked comes back, whatever happened to that pick. The reason of a replacement is not part of any hash.

A weight is what the community gave: one entry each, more for a role (`role_bonus`) or one for each NFT up to a limit (`nft_count`), as `weight_mode` says. The program does not check how a weight came about, only that the draw used the weights of the list.

What the program checks about replaced picks, in `picks` and `reroll_requests`:

- A request names in `replaced_pick_indexes` as many different picks as `pick_count` says. All were drawn before it, and no earlier request named them. With a `pick_index` it names that one pick only.
- A named pick has the `id` of the request in `rerolled_by_request_id`, a time in `rerolled_at`, and the status `replaced`, or `expired` when it was not claimed in time. No other pick has any of these, except the status `expired`.
- The new picks have the `id` of the request in `drawn_by_request_id`. Their positions are in `new_pick_indexes`, the first one also in `first_new_pick_index`. The request is then `done`, or `empty` when nobody was left.
- Only the last requests can still be `pending`. They have no new picks, and a giveaway that is `completed` has no such request.
- There is no other pick, and never more picks that stand than the first draw gave.

## nftools-giveaway-v2-points

The same rules, with two differences.

1. The first part of the seed is `nftools-giveaway-v2-points`.
2. The weights come from a closed season of points: `weight = min(cap, floor(balance / step))`. The data names the season, its `snapshot_hash`, `step` (1 to 1,000,000) and `cap` (1 to 100) in the field `points`. It does not say which balance belongs to which entrant. What can be checked is that the weights fit: every weight above 0 needs a balance in the season that gives it, and no balance is used twice.

## nftools-points-snapshot-v1

The data of a closed season holds `rows` (`member_hash`, `balance`) and `entries` (`member_hash`, `source`, `delta`).

1. `member_hash` is the hash of 32 salt bytes followed by the text `season_public_id:discord_user_id`. This salt is not published, so a row cannot be worked out from a Discord user ID. A row can still point to a person: when only one row gives the weight of an entrant, the giveaway points to that row, and somebody who knows the ID of the entrant then knows the balance and the entries. Members of the server may also recognise a high balance.
2. `rows` are sorted by `member_hash`. Every balance is above 0. `snapshot_hash` is the hash of the lines `member_hash:balance`, each ended by a line feed.
3. `entries` are sorted by `member_hash`, then by `source` (`activity`, `season_carry`, `staff`), then by `delta` as a number. A `delta` is a whole number from -1,000,000 to 1,000,000 and not 0. `ledger_hash` is the hash of the lines `member_hash:source:delta`, each ended by a line feed.
4. Every balance is the sum of the deltas of its member. A member with entries and no row has a sum of 0.
5. `snapshot_count` is the number of rows, `snapshot_total` the sum of the balances.

### The made-up draws in `examples`

In `draw-vectors.json` and `points-vectors.json` the secret is called `secret_hex` and the salt `salt_hex`. `picks` holds the first winners. `rerolls` holds the replacements in the order in which they are drawn: each takes `pick_count` further picks, listed in its own `picks`. `replaces_pick_index` is the position of the pick that is replaced. It is missing when several are replaced at once. It only describes: which pick is replaced never changes who comes next.
