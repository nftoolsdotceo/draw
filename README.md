# NFTools draw

This program checks a giveaway that was drawn with NFTools. It works out the draw again from the public data of the giveaway and compares the result with the picks in that data. The data has no names: every pick is a hash. To check a winner who was announced, add `--entrant` and the Discord user ID of that person ([see below](#was-i-in-the-draw-was-i-picked)). This is the program NFTools itself draws with.

You do not need an account, and nothing has to be installed except Node.

## Check a giveaway

1. Install [Node](https://nodejs.org), version 24 or newer.
2. Download this folder and open a terminal in it.
3. Open the page of the giveaway ("Draw proof" under its post in Discord). Near the end of the page, open "Proof data (JSON)" and save it in this folder as `proof.json`.
4. Run:

```
node bin/verify-proof.mjs --file proof.json
```

The last line is the answer:

| Last line                 | Meaning                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `verify-proof: PASS`      | The picks in the data are the ones this list, this block and this secret give                                                            |
| `verify-proof: FAIL`      | Something does not fit. The lines above say what                                                                                         |
| `verify-proof: UNDECIDED` | The giveaway is not drawn yet, or a replacement is being drawn. Save the file again later. A giveaway that was cancelled stays undecided |

If a line says `this copy does not know the rules`, your copy is older than the rules of that giveaway or season. Get the newest copy from <https://github.com/nftoolsdotceo/draw> and run it again before you conclude anything.

To see what a pass looks like, run it on the made-up giveaway in this folder: `node bin/verify-proof.mjs --file examples/proof-sample.json`

## Was I in the draw? Was I picked?

Add your Discord user ID: the number of 17 to 20 digits, not your name and not a hash from the data. It stays on your computer.

```
node bin/verify-proof.mjs --file proof.json --entrant YOUR_DISCORD_USER_ID
```

The answer is in the lines that begin with `entrant:`, not in the last line, which says `PASS` also when you are not on the list. The first one says whether you are on the list and how many of all entries were yours. The second one says whether you were picked, and whether that pick still stands or was replaced later. It is only there when no check failed.

With the ID of somebody else it tells the same about that person, so you can check a winner who was announced. To try it on the made-up giveaway: `node bin/verify-proof.mjs --file examples/proof-sample.json --entrant YOUR_DISCORD_USER_ID`, with a made-up ID in place of the last word. The ID that is a 3, sixteen zeros and a 3 is on the list and was not picked. The others stand in `examples/draw-vectors.json`, in the draw `three-rerolls`.

The page of the giveaway can tell you too whether you are on the list. The answer relies on the salt published in the data, which no check covers: with a wrong salt it says you are not on the list although you are.

After the draw that salt is public, so anybody who knows a Discord user ID can see whether that person was in the draw, with how many entries, and whether they were picked.

## Was the block real?

The first command does not look at Solana. This one asks a public Solana server whether the block exists, has the published hash and time, and is the first one at or after the slot that was fixed before:

```
node bin/verify-chain.mjs --file proof.json
```

`UNAVAILABLE` means that nothing is decided: the server did not answer in time, does not have the block (not yet, or no longer), belongs to another Solana network, or does not say to which one it belongs. It says nothing about the giveaway. The line before the last one says what to do. You can name another server with `--rpc`. Many servers keep only the newest blocks, so an old giveaway may need another one. If several servers that keep old blocks say this, do not count the block as checked.

The server has to belong to Solana's main network (mainnet-beta). What a server of any other network answers says nothing about the giveaway.

This check needs a real giveaway. The made-up ones in `examples` have a made-up block, so on them it says `FAIL` or `UNAVAILABLE`, never `PASS`.

## When entries came from points

Some giveaways take the number of entries from a season of points. Their data has a part called `points`, and the first command then asks for a second file. On the page of the giveaway follow "See the season record", open `snapshot.json` there and save it in this folder. Then run:

```
node bin/verify-proof.mjs --file proof.json --season-file snapshot.json
```

To check the season alone: `node bin/verify-season.mjs --file snapshot.json`

To try it on a made-up giveaway with its made-up season: `node bin/verify-proof.mjs --file examples/points-proof-sample.json --season-file examples/season-sample.json`

## Exit codes

For scripts. The code goes with the last line:

| Code | `verify-proof`                      | `verify-season`     | `verify-chain`                                           |
| ---- | ----------------------------------- | ------------------- | -------------------------------------------------------- |
| 0    | `PASS`                              | `PASS`              | `PASS`                                                   |
| 1    | `FAIL`                              | `FAIL`              | `FAIL`                                                   |
| 2    | `UNDECIDED`, or nothing was checked | nothing was checked | nothing was checked, also when the giveaway is not drawn |
| 3    | not used                            | not used            | `UNAVAILABLE`                                            |

"Nothing was checked" means a wrong option, or a file or download that is missing or cannot be read. Then a message says what was wrong, and there is no `PASS` or `FAIL`.

## What a pass shows

- The secret number is the one whose fingerprint is in the data.
- The list of entrants fits its fingerprint.
- By the times in the data, the block came after entries closed. Whether the block is real is the check above.
- The winners, and every replacement, are the ones the rules give, in that order.

## What a pass does not show

- That the data is the same as on the day of the draw. A copy that you saved when entries closed lets you compare.
- That the slot was fixed before the block was known. The data says which slot it was; a copy that you saved when entries closed shows whether it was changed.
- That nobody knew the secret early. Somebody with full access to the NFTools database could read it before the draw, or change the list after it.
- That everybody was let in who should have been, or had the right number of entries. The list shows who was in the draw, not who was left out or why.
- That a winner was replaced for a good reason. Staff decide whether a winner is replaced, and after the draw anybody, staff too, can work out who comes next. That is why every replacement is listed in the data.
- That the title, the prize and the number of winners are the ones that were announced. No hash covers them, and the number of winners only has to fit the number of picks. Compare them with the announcement. The total weight in the data (`manifest_total_weight`) is not checked either: the program adds up the weights itself.
- That no giveaway was cancelled because of its result. Staff can cancel before entries close and in some cases after that, but not once the block is recorded, and they can start a new giveaway. NFTools does not show them the result before the block is recorded. But somebody with full access to the NFTools database could work it out as soon as the block exists. A cancelled giveaway stays `UNDECIDED`, so ask why it was cancelled.
- That a prize was delivered.

## You do not have to believe this program either

The rules are written down in [SPEC.md](SPEC.md), short enough to program yourself in any language. `examples/draw-vectors.json` and `examples/points-vectors.json` hold made-up draws with the list, the seed and the picks of each, so you can test your own version. `node check-examples.mjs` runs this program over all of them.

Every giveaway names its rules in the field `spec`. Rules never change under the same name, and this program keeps all of them, so the newest copy checks old giveaways too. [CHANGES.md](CHANGES.md) lists what each version added.

This is a copy that is published for reading and checking. Questions and changes sent here are not read. If you have a question about a giveaway, ask the staff of the community that ran the giveaway.
