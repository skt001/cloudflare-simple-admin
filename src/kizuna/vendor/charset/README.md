# Vendored @portable/charset (Shift_JIS only)

Copied from @portable/charset 0.1.0 (MIT, see LICENSE): encode, define,
errors, shift_jis, internal/run, internal/tables, tables/jis0208.
Two imports were localized: @portable/bytes/internal became
bytes-internal.js, and @portable/errors became a local Error subclass.

Why vendored: importing { shiftJis } from '@portable/charset/shift_jis'
through the package re-export entry loses the module initializer under
Wrangler's bundler, leaving shiftJis undefined at runtime (verified
2026-12-27, wrangler 4.177.0). The package stays in dependencies so the
vendored copy can be refreshed by re-copying.
