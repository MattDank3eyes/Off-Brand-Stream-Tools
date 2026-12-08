# Store manager API

This API lets an agent (Eko) or a script change how `/merch` is presented. Prices, cart, and checkout stay on Fourthwall. The API cannot create orders, charge money, or change anything in the Fourthwall account.

Matt can edit the same fields in a browser at `/admin/store` after signing in. Set `STORE_ADMINS` to his username. That page uses the normal login session and CSRF token.

## Fourthwall catalog token

The product grid is filled from Fourthwall only when `FOURTHWALL_STOREFRONT_TOKEN` is set on the server. Create that token in the Fourthwall dashboard:

**Settings → For developers → Storefront API → Create token**

https://mattdanks-store-front-shop.fourthwall.com/admin/dashboard/settings/for-developers/

Fourthwall also documents that screen as https://admin.fourthwall.com/?redirectPath=/settings/for-developers/

The token starts with `ptkn_`. It is sent only on server-side requests. Do not put it in this API, in a page, or in git.

## Authentication

Set `STORE_MANAGER_TOKEN` on the server (a long random string). Send it on every request:

```bash
Authorization: Bearer $STORE_MANAGER_TOKEN
```

A missing or wrong token gets `403`. The comparison is constant-time. Calls are limited to 30 per minute per IP (`429`).

```bash
export BASE=https://offbrandstreamertools.stream
export STORE_MANAGER_TOKEN='paste-the-server-token'
```

Use `http://127.0.0.1:3000` for `BASE` when the app is running locally.

## Read the config

```bash
curl -sS "$BASE/api/store/config" \
  -H "Authorization: Bearer $STORE_MANAGER_TOKEN"
```

`version` goes up by one on every successful change. `open` false shows "Coming soon" on `/merch`.

## Replace the config

`PUT` replaces the stored config. Send the whole document. Omitted collections fall back to Shardscape, OBST, and MattDank3eyes, all visible. Text fields reject `<` and `>`. URLs must be `http:` or `https:` with no username or password.

```bash
curl -sS -X PUT "$BASE/api/store/config" \
  -H "Authorization: Bearer $STORE_MANAGER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "open": true,
    "announcement": "Shardscape is in the shop",
    "hero": {
      "title": "The Shardscape shop",
      "subtitle": "Tees, hoodies, stickers and mugs. Cart and checkout stay on the shop.",
      "image": "https://cdn.fourthwall.com/banner.jpg",
      "ctaLabel": "Shop the store",
      "ctaUrl": "https://mattdanks-store-front-shop.fourthwall.com/"
    },
    "featured": [
      "PRODUCT_ID_OR_SLUG",
      "https://mattdanks-store-front-shop.fourthwall.com/products/shardscape-tee"
    ],
    "collections": {
      "shardscape": { "visible": true, "order": 0 },
      "obst": { "visible": true, "order": 1 },
      "mattdank3eyes": { "visible": true, "order": 2 }
    },
    "products": {
      "PRODUCT_ID_OR_SLUG": { "hidden": false, "badge": "New", "sort": 0 }
    }
  }'
```

Badges are short plain text. `New` and `Limited` are the usual ones. `sort` is an integer from -1000 to 1000 (lower comes first). `hidden` true removes the product from `/merch`.

## Change one product

```bash
curl -sS -X PATCH "$BASE/api/store/products/PRODUCT_ID_OR_SLUG" \
  -H "Authorization: Bearer $STORE_MANAGER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"badge":"Limited","hidden":false,"sort":1}'
```

Fields you leave out stay as they are. The same body works at `PATCH /api/store/products` if you include `"id"`.

## Audit log

Every put, patch, admin save, and revert appends a row: timestamp, actor (`token` or `user:<username>`), action, version, and a diff. The token itself is never written.

```bash
curl -sS "$BASE/api/store/audit" \
  -H "Authorization: Bearer $STORE_MANAGER_TOKEN"
```

## Revert

`version` is the version to restore (the config as it was after that change). Revert writes a new version; it does not delete history.

```bash
curl -sS -X POST "$BASE/api/store/revert" \
  -H "Authorization: Bearer $STORE_MANAGER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"version": 1}'
```

Unknown versions return `404`.

## What this API does not do

- It does not create a Fourthwall cart, checkout, or order.
- It does not change products, prices, or collections inside Fourthwall. Those come from the Storefront API read.
- It does not embed the Fourthwall shop. Shop pages cannot be framed; `/merch` links out instead.
