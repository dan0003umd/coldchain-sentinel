"""Cognito pre sign-up trigger: only allow self-registration with a UMD email.

Runs before Cognito creates a self-registered account. Accounts that an admin
creates (triggerSource PreSignUp_AdminCreateUser) are not restricted. The user
still has to confirm the account with the code Cognito emails them; this
function never auto-confirms anyone.
"""
import os

ALLOWED_DOMAINS = {
    d.strip().lower()
    for d in os.environ.get("ALLOWED_EMAIL_DOMAINS", "umd.edu,terpmail.umd.edu").split(",")
    if d.strip()
}


def handler(event, context):
    if event.get("triggerSource") != "PreSignUp_SignUp":
        return event

    email = (event.get("request", {}).get("userAttributes", {}).get("email") or "").strip().lower()
    domain = email.rsplit("@", 1)[1] if email.count("@") == 1 else ""
    if domain not in ALLOWED_DOMAINS:
        allowed = " or ".join("@" + d for d in sorted(ALLOWED_DOMAINS))
        # Cognito shows this text to the person signing up
        raise Exception(f"Please register with your UMD email address ({allowed}).")
    return event
