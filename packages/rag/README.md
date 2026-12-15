# @autessa/rag

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Ground your agent's answers in your own Autessa data. For developers building retrieval over AutessaDB tables and Drive:
- Search a table or a Drive, and get results in the same shape either way.
- Filter rows.
- Read files.

## Quickstart

**1. Install**

```bash
npm install @autessa/rag
```

**2. Set your key.** A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works. It acts as you, so it reaches only the tables and Drives you can open ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)).

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Search**

```ts
import { Rag } from '@autessa/rag';

const rag = new Rag();
const { hits } = await rag.search({ drive: 'drv_123', query: 'How long do refunds take?', topK: 3 });
for (const h of hits) console.log(h.score.toFixed(2), h.source, h.text);
```

Expected output:

```
0.87 /policies/refunds.pdf Refunds are issued within 5 business days...
```

To search a table's vectorized column instead, pass `{ table: 'tbl_faq', column: 'answer', query }`.

## Filter rows

```ts
for await (const row of rag.query('tbl_leads', { where: { status: 'new', score: { gte: 50 } }, orderBy: { createdAt: 'desc' } })) {
  console.log(row.id, row.columnData);
}
```

- Give a plain value to match it exactly.
- Or use one of these operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `contains`, `icontains`, `startsWith`, `endsWith`, `in`, `notIn`, `between`, `isNull`.
- For full control, pass `whereGroups` instead.

## Reference

| Method | |
|---|---|
| `search({ table, column, query, topK })`, `search({ drive, query, topK, filters })` | `{ hits: [{ id, score, text, source, metadata }] }` |
| `query(table, options)` | Rows, across pages |
| `getRow`, `insertRow`, `updateRow`, `indexRecord` | Single rows. Build values with `col.text()`, `col.int()`, `col.float()`, `col.bool()`, `col.date()` and `col.select()` |
| `drive.ls`, `drive.find` | Folder listings and file search by name, across pages |
| `drive.grep`, `drive.read`, `drive.search`, `drive.stat`, `drive.downloadUrl` | File contents and details |

The key must be allowed to read the table or Drive. If it isn't, you get one of two errors today:
- an `AuthError` (401) with a hint, when the key has no access;
- a `ValidationError` (400), when it lacks read or write on a table.

## License

Apache-2.0.
