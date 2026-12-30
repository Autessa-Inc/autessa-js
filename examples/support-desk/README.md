# Example: support desk with the Autessa CDK

A FAQ table, an AutessaScript tool, a support agent with its firewall config, a web portal, a phone number, and permissions, deployed with `@autessa/cdk`.

```bash
npm install --save-dev @autessa/cdk @autessa/autessascript-types
export AUTESSA_DEPLOY_KEY_DEV="<deploy key>"
npx autessa-cdk build                  # writes .autessa/manifest.json
npx autessa-cdk diff --stage dev       # preview, marks WIDENS ACCESS
npx autessa-cdk deploy --stage dev
```

On Windows (PowerShell):

```powershell
npm install --save-dev @autessa/cdk @autessa/autessascript-types
$env:AUTESSA_DEPLOY_KEY_DEV = "<deploy key>"
npx autessa-cdk build                  # writes .autessa/manifest.json
npx autessa-cdk diff --stage dev       # preview, marks WIDENS ACCESS
npx autessa-cdk deploy --stage dev
```
