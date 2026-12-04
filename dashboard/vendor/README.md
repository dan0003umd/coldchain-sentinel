# Vendored libraries

Copied from npm so the dashboard does not depend on a CDN (some networks, including
some campus Wi-Fi, block or stall `cdn.jsdelivr.net`, which left the page blank).

| File | Package | License |
| --- | --- | --- |
| `chart-4.4.1.umd.min.js` | `chart.js@4.4.1` (`dist/chart.umd.js`, minified build) | MIT |
| `amazon-cognito-identity-6.3.12.min.js` | `amazon-cognito-identity-js@6.3.12` (`dist/amazon-cognito-identity.min.js`) | Apache-2.0 |

Both files keep their original license headers. To update, replace the file with the
same path from the new npm version and change the `<script>` tags in `index.html`.
