// One-off EAS setup check, run by CI on a "[eas-setup]" commit.
// Uses the EXPO_TOKEN secret (never printed) to confirm who the token acts as,
// find the Expo project "myrecipebook" on the owner's account, and create it
// if it does not exist yet. Prints the project ID (not a secret) as a GitHub
// notice so it can be added to mobile/app.config.ts.
const token = process.env.EXPO_TOKEN;
if (!token) {
  console.log('::warning::EXPO_TOKEN secret is not set.');
  process.exit(1);
}
const SLUG = 'myrecipebook';

async function gql(query, variables = {}) {
  const res = await fetch('https://api.expo.dev/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors) {
    const msg = (body.errors ?? []).map((e) => e.message).join('; ') || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body.data;
}

async function main() {
  const me = await gql(`query { meActor { __typename id
  accounts { id name apps(limit: 50, offset: 0) { id slug fullName } } } }`);
  const actor = me.meActor;
  if (!actor) throw new Error('Token was not accepted (no actor).');
  const accounts = actor.accounts ?? [];
  console.log(`::notice title=EXPO_TOKEN works::Token acts as a ${actor.__typename}; accounts: ${accounts.map((a) => a.name).join(', ')}`);

  const owner = accounts.find((a) => a.apps.some((p) => p.slug === SLUG)) ?? accounts[0];
  if (!owner) throw new Error('The token has no Expo account.');
  let app = owner.apps.find((p) => p.slug === SLUG);
  if (!app) {
    const created = await gql(
      `mutation ($accountId: ID!, $projectName: String!) {
       app { createApp(appInput: { accountId: $accountId, projectName: $projectName }) { id fullName } } }`,
      { accountId: owner.id, projectName: SLUG },
    );
    app = created.app.createApp;
    console.log(`::notice title=Expo project created::${app.fullName}`);
  }
  console.log(`::notice title=Expo project ID::${app.fullName ?? `@${owner.name}/${SLUG}`} id=${app.id}`);
}

main().catch((e) => {
  console.log(`::error title=EAS setup failed::${e?.message ?? e}`);
  process.exit(1);
});
