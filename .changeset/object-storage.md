---
'kramahq': minor
---

Artifacts, transcript bodies and the snapshots of waiting runs can be kept in object storage: Amazon S3, an S3-compatible store such as Cloudflare R2 or SeaweedFS, or Azure Blob Storage. Set `KRAMA_OBJECT_STORE` to `s3` or `azure`. The first start copies the files already in the data folder.
