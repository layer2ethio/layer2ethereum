# Token fees

The fee rights of $L2E on Raydium belong to a Solana program, `solana/programs/fees`, not to a wallet. The program has one address of its own (seed `owner`). It has no private key. That address is:

- the admin, fee wallet and key holder of the token's LaunchLab platform
- the creator of the token's Raydium pool, which is where the creator fee goes
- the holder of the fee key of the locked liquidity. Raydium's lock program holds the liquidity itself, and nobody can take it out

| Instruction | Who | What it does |
|---|---|---|
| 0 set up | the deploying wallet, once | stores the two receivers, creates the Raydium platform in the program's name |
| 1 claim | anyone | signs one of three Raydium calls (launch curve fees, creator fee, fees of the locked liquidity). The receiver must be the program's own token account |
| 2 split | anyone | pays settlers their share of new SOL and books the rest for the project. The rest stays in the program |
| 3 split tokens | anyone | sends the $L2E side of the liquidity fees to the settlers, all of it |
| 4 pull | the project's key | takes out SOL that is booked for the project, to that same address |

There is no other instruction. Nothing changes the receivers, the settlers' share or its limit, moves the fee key, or changes the platform. The share and the limit are in the config account (seed `config`):

`tag 1 | project 32 | settlers 32 | share u16 of 10000 | limit u64 | settlers paid u64 | project earned u64 | project pulled u64`

`pull` uses only the program's own two accounts and a plain SOL transfer, so it works without Raydium, this service or the token.

This service claims and splits every five minutes (`src/fees/crank.js`). It cannot choose where the money goes, and anyone else can send the same transactions.

## On mainnet

| | |
|---|---|
| Program | `13JCsYLjPyFK3NMEQyyJ42X3yCJ5dqr9ZEvczorzRdmb` |
| Its own address, which holds the money | `983AK62ky8uWcjkrRQDGNzfruHG57GjFT1aCyBtcxBsN` |
| Config account | `77E9UgPW5wi85je63LdMw6hpvFhW8Ms7xyFG7FmyigGB` |
| The project's key: can pull what is booked, and holds the right to change the program | `GDJB9Rjg6wgXRsF8AzHv4iwzmrqeXtRKMx9p3oyRMsFG` |
| Settlers' treasury | `4C17gWhx1CvxVhJT7zLR3PznYAtbZ6AsAiEozzeKMKUy` |

The settlers get 1,250 of 10,000 parts of the SOL until they have received 10 SOL from the program, and the token side of the liquidity fees without a limit. The project's key is kept apart from the service. The service cannot pull.

The whole path, from the launch to the pool to a pull, runs against Raydium's real programs in `test/fees.test.js`. `node scripts/fetch-raydium.js <folder>` copies them from mainnet, `RAYDIUM_FIXTURES=<folder> npm test` uses them.
