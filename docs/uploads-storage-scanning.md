# Upload storage & malware scanning

Every file uploaded to StarlingAI (the document library and chat attachments) is
**virus-scanned, then stored** in an S3-compatible object store. Both are bundled
and **on by default**.

## Flow

```
upload ──► ClamAV scan ──► [clean] ──► object store ──► ingest / use as context
                       └──► [infected]  → 422 rejected (never stored)
                       └──► [scanner down] → 503 rejected (fail-closed)
```

- Scanning is **synchronous** — the request waits for the verdict. An infected
  file is rejected (`422`) and never stored or ingested; if the scanner is
  unreachable the upload is rejected too (`503`, fail-closed) rather than storing
  bytes unscanned. Rejections are audited (`upload_infected` / `upload_scan_failed`).
- Storage is **S3-compatible**: the bundled SeaweedFS by default, or **real AWS
  S3** by pointing config at your bucket — same API, drop-in swap. `local` keeps
  files on the gateway's disk (the legacy behaviour).

## Bundled services

`docker compose up` brings up:

- **`seaweedfs`** — S3-compatible object storage on `:8333` (internal-only, never
  published). Its credentials: the dev default in `docker/seaweedfs/s3-config.json`,
  or, once setup has generated a key, `docker/seaweedfs/s3-config.local.json`, which
  git ignores and no image build takes; `.env` names it for compose
  (`SAI_SEAWEEDFS_S3_CONFIG_FILE`).
- **`clamav`** — `clamd` on `:3310`. Its signature database (~1 GB) loads on
  first start, so it's **~1–2 minutes before scans succeed** — uploads fail closed
  (503) until then, then work. ClamAV holds the DB in RAM, twice while it loads a new
  one (3 GB `mem_limit`, `SAI_CLAMAV_MEM_LIMIT`). It has no way to the internet, because
  it opens files from strangers.
- **`clamav-update`** — fetches new signatures at start and once a day, on a network of
  its own (`starlingai-clamav`), into the volume `clamav` reads.

## Configuration

Everything is env-driven (`.env` / config `storage`):

| Env | Default | Meaning |
|---|---|---|
| `SAI_STORAGE_BACKEND` | `s3` | `s3` or `local` |
| `SAI_S3_ENDPOINT` | `http://seaweedfs:8333` | leave **empty** for real AWS S3 |
| `SAI_S3_REGION` / `SAI_S3_BUCKET` | `us-east-1` / `starlingai-uploads` | |
| `SAI_S3_ACCESS_KEY_ID` / `SAI_S3_SECRET_ACCESS_KEY` | dev creds | **change for production** |
| `SAI_S3_FORCE_PATH_STYLE` | `true` | `true` for SeaweedFS/MinIO, `false` for AWS S3 |
| `SAI_SEAWEEDFS_S3_CONFIG_FILE` | `s3-config.json` | the file of `docker/seaweedfs/` the bundled SeaweedFS takes its credentials from; setup sets `s3-config.local.json` |
| `SAI_UPLOAD_SCAN` | `true` | `false` to disable ClamAV scanning |
| `SAI_CLAMD_HOST` / `SAI_CLAMD_PORT` | `clamav` / `3310` | |

Keys are stored as `$ENV` references, never inlined into the compiled config.

### Switch to real AWS S3

```bash
SAI_S3_ENDPOINT=                       # empty → the AWS default endpoint
SAI_S3_REGION=eu-central-1
SAI_S3_BUCKET=my-starlingai-uploads
SAI_S3_ACCESS_KEY_ID=AKIA...           # or leave the keys unset to use the
SAI_S3_SECRET_ACCESS_KEY=...           # instance role / AWS default credential chain
SAI_S3_FORCE_PATH_STYLE=false
```

Then drop the bundled `seaweedfs` service — nothing else changes.

## Production notes

- Change the SeaweedFS dev credentials, or use real AWS S3. Where `.env` holds no
  `SAI_S3_SECRET_ACCESS_KEY` or the dev default, `pnpm sai setup` (and the first
  `sai start` without a `.env`) generates one into `.env`, writes it into
  `docker/seaweedfs/s3-config.local.json` (mode `0600`, as `.env`) and sets
  `SAI_SEAWEEDFS_S3_CONFIG_FILE=s3-config.local.json`; it never writes the tracked
  `s3-config.json`. To change the keys by hand, change `SAI_S3_*` and that local file.
  The gateway's file tools read nothing under `docker/seaweedfs/`.
- An older setup wrote the generated key into the tracked `s3-config.json`, where
  `git commit -a` takes it. Move it: copy `docker/seaweedfs/s3-config.json` to
  `docker/seaweedfs/s3-config.local.json`, add
  `SAI_SEAWEEDFS_S3_CONFIG_FILE=s3-config.local.json` to `.env`, run
  `git checkout -- docker/seaweedfs/s3-config.json`, then recreate the service
  (`pnpm sai start`).
- `clamav-update` keeps the signatures fresh with the image's built-in `freshclam`, and
  `clamav` loads them within a few minutes; the DB persists across restarts in the
  `gc-clamav-data` volume. `clamav-update` turns **unhealthy when the signatures are a
  week old** (no way to `database.clamav.net`, for instance); `clamav` itself stays
  healthy and goes on scanning with the old ones.
- Files above `storage.scan.maxScanBytes` (default 100 MB) are rejected (`422`); with
  `storage.scan.rejectOverMaxBytes: false` they are stored unscanned. Keep the limit in
  step with clamd's `StreamMaxLength`.
