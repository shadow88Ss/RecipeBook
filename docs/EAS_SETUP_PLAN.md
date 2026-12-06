# Expo EAS Setup Plan — iPhone testing without the Mac

Goal: the owner installs and tests new app versions on an iPhone without running anything on the Mac. Two stages; stage A costs nothing.

## Stage A — Expo Go + EAS Update (free, no Apple account)
How it works: CI publishes each green version of the app's JavaScript to EAS Update. The owner opens it in **Expo Go** (already used for earlier phone checks) from a link or QR code on expo.dev. No build, no Mac, no Apple account.

Fits because the app uses only modules that Expo Go includes (Expo Router, SecureStore, Localization, Camera, WebBrowser) and is on SDK 57, the SDK Expo Go supports.

Owner steps (one at a time, on the phone):
1. Sign in or sign up at expo.dev (free plan).
2. Create a project named `myrecipebook` and send Claude its **project ID** (a UUID shown on the project page; not a secret).
3. Create an access token (Account settings → Access tokens), and save it as the GitHub secret `EXPO_TOKEN` (GitHub → RecipeBook → Settings → Secrets and variables → Actions). Never paste it in chat.
4. In the project's Environment variables, environment "preview", add the four public values: `EXPO_PUBLIC_APP_ENV=staging`, `EXPO_PUBLIC_API_BASE_URL=https://recipebook-xvd3.onrender.com`, `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` (the publishable/anon key only, same as the Mac's `.env.local`). Claude can do this step instead once the token exists.

Claude's steps: add `extra.eas.projectId`, `updates.url` and `runtimeVersion` to `mobile/app.config.ts`, add `expo-updates`, add a CI job that runs `eas update --branch dev --environment preview` after the mobile job passes on the DEV branch, and post the Expo Go link. Verification level: this gives **iPhone** evidence only when the owner opens it and reports what they saw.

Limits: Expo Go cannot test features needing custom native code (none today) and is not how the final app ships.

### Status (2026-12-06)
- Owner created the Expo account (`ssdhanhanis-team`) and a robot token saved as `EXPO_TOKEN`; CI's `[eas-setup]` check confirmed it and found project `myrecipebook` (`89e9165c-ca4b-4e47-860e-ee52c0ed9f3d`).
- `mobile/app.config.ts` has `extra.eas.projectId`, `updates.url` and `runtimeVersion: 'exposdk:57.0.0'` (Expo Go's runtime, so updates open in Expo Go). `expo-updates` ~57.0.24 added.
- CI job `eas-update` runs after `deploy-dev` succeeds on the DEV branch: sets the 4 public `EXPO_PUBLIC_*` values in the EAS "preview" environment (publishable key only), publishes an iOS update to channel `preview`, and prints the Expo Go link as a notice.
- 2026-12-06: first publish succeeded (60c254b, update group 328ed30b-60f7-4f22-bfc8-ec5e2326210c). First run failed because app.config.ts validates EXPO_PUBLIC_* when EAS CLI reads the config; the job now sets the public values. Verification: automated (published); iPhone pending the owner opening it.
- Before stage B (real builds), change `runtimeVersion` to a native policy (e.g. fingerprint).

## Stage B — real iOS builds via TestFlight (needs Apple Developer Program, 99 USD/year)
When native modules, push notifications, Sign in with Apple or App Store readiness are needed:
1. Owner enrolls in the Apple Developer Program (owner approval: paid service).
2. Owner creates the app in App Store Connect with the final bundle id (replaces the placeholder `com.myrecipebook.app.staging`), and an App Store Connect API key stored in EAS (not chat).
3. Claude runs `eas build --profile testflight-internal --platform ios` in the cloud and `eas submit` to **internal** TestFlight testers only (owner approval for the first submission; external testing and App Store publication always need approval).
4. Owner installs from the TestFlight app; later versions arrive as TestFlight updates or as EAS Updates on top of the build.

Ad hoc "internal distribution" builds are possible too but need each device's UDID registered; TestFlight is simpler from a phone.

## Costs and limits
- EAS free plan: limited monthly builds and 1,000 monthly active users for updates; enough for testing. CI queues builds only on `[eas-build]` commits.
- No paid Expo plan is needed for stage A or B.
