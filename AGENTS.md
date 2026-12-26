# PURP stack development

Preserve existing interfaces, the selected provider, the permission boundary and session isolation. Never treat retrieved history as new authorization. Keep imported histories, credentials, local profiles, signing keys and raw device captures outside version control. Use isolated fixtures for tests.

Reproduce failures before changing the implementation. Keep regression tests active. Compare equal workloads and report measured timings separately from functional correctness. Preserve existing user data. Changes go through pull requests. Require maintainer approval before any release.
