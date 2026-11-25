# Reserve California campsite search

Use this skill when the owner asks for campsites near a ZIP code.

## Run

```sh
bun skills/skill_reserve_california/search.ts --zip 94901 --radius 200 --length 21
```

Arguments:

- `--zip` — five-digit ZIP near the owner's home.
- `--radius` — search radius in miles.
- `--length` — vehicle length in feet (omit for a tent).

The script prints JSON with campsites that fit the rig, sorted by distance.
The catalog is local and deterministic; confirm live availability on
[ReserveCalifornia](https://www.reservecalifornia.com).

## After the search

- Save the durable facts the owner shared (vehicle, home ZIP) as profile memory.
- If the search was manual, note the command and parameters. If it repeats,
  write a tighter version of this skill with the owner's defaults.
