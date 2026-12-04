// =====================================================================
// auth.js — sign-in and registration with the team's Cognito user pool
// (see docs/auth.md). Uses the amazon-cognito-identity-js library (SRP
// sign-in, no hosted page). The library keeps the session in the browser,
// so a refresh stays signed in.
//
// Registration: anyone with a UMD email can create an account (the
// PreSignUpFunction in template.yaml rejects other emails). Cognito emails a
// 6-digit code to confirm it. New accounts can view incidents; adding notes
// and overriding a status need the "reviewers" group, which an admin grants.
// =====================================================================

function userPool() {
  return new AmazonCognitoIdentity.CognitoUserPool({ UserPoolId: USER_POOL_ID, ClientId: CLIENT_ID });
}

function cognitoUser(email) {
  return new AmazonCognitoIdentity.CognitoUser({ Username: email, Pool: userPool() });
}

// turn a Cognito error into a readable Error that keeps its code (e.g. UserNotConfirmedException)
function cognitoError(err, fallback) {
  let message = (err && err.message) || fallback;
  message = message.replace(/^PreSignUp failed with error\s*/i, ""); // message from our sign-up check
  const e = new Error(message);
  e.code = err && (err.code || err.name);
  return e;
}

// sign in with email + password -> resolves with the user's email
function signIn(email, password) {
  return new Promise((resolve, reject) => {
    const details = new AmazonCognitoIdentity.AuthenticationDetails({ Username: email, Password: password });
    cognitoUser(email).authenticateUser(details, {
      onSuccess: () => resolve(email),
      onFailure: (err) => reject(cognitoError(err, "Sign-in failed")),
      // accounts an admin made without a permanent password land here
      newPasswordRequired: () =>
        reject(new Error("This account still has a temporary password. Ask the admin to set a permanent one.")),
    });
  });
}

// create an account -> Cognito emails a confirmation code
function signUp(email, password) {
  return new Promise((resolve, reject) => {
    const attrs = [new AmazonCognitoIdentity.CognitoUserAttribute({ Name: "email", Value: email })];
    userPool().signUp(email, password, attrs, null, (err, result) => {
      if (err) return reject(cognitoError(err, "Could not create the account"));
      resolve(result);
    });
  });
}

// confirm the account with the code from the email
function confirmSignUp(email, code) {
  return new Promise((resolve, reject) => {
    cognitoUser(email).confirmRegistration(code, true, (err) => {
      if (err) return reject(cognitoError(err, "Could not confirm the account"));
      resolve();
    });
  });
}

// send the confirmation code again
function resendCode(email) {
  return new Promise((resolve, reject) => {
    cognitoUser(email).resendConfirmationCode((err) => {
      if (err) return reject(cognitoError(err, "Could not resend the code"));
      resolve();
    });
  });
}

// the current session, or null if nobody is signed in (refreshes expired tokens automatically)
function currentSession() {
  return new Promise((resolve) => {
    const user = userPool().getCurrentUser();
    if (!user) return resolve(null);
    user.getSession((err, session) => resolve(err || !session || !session.isValid() ? null : session));
  });
}

// the ID token the API expects in the Authorization header
async function getIdToken() {
  const session = await currentSession();
  if (!session) throw new Error("Please sign in.");
  return session.getIdToken().getJwtToken();
}

// the signed-in user's email (shown in the top bar)
async function currentEmail() {
  const session = await currentSession();
  return session ? session.getIdToken().payload.email : null;
}

// true if the signed-in user is in the "reviewers" group (can add notes and override)
async function currentIsReviewer() {
  const session = await currentSession();
  const groups = session ? session.getIdToken().payload["cognito:groups"] || [] : [];
  return groups.includes("reviewers");
}

function signOut() {
  const user = userPool().getCurrentUser();
  if (user) user.signOut();
  showLogin();
}
