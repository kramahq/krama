---
'@kramahq/provisioner-kubernetes': patch
'@kramahq/server': patch
---

With several replicas, a server no longer removes a sandbox just because it does not hold it. A sandbox (and a place in a dense pod) is an orphan only by shared state: its run ended or is gone, or a run that should be driven has had no live lease for a long while. One replica at a time reaps (a lease on the database), a new replica leaves what others drive alone, and nothing is removed if the shared state cannot be read. A single server behaves as before.
