# Security policy

## Reporting a problem

Report security problems privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**. Please do not open a public issue for a security problem.

Include what you did, what happened, and the browser and version you used. A sample file, such as
a PDF or backup that causes the problem, helps.

## Supported versions

Only the latest release and the site on GitHub Pages get fixes.

## How LambdaGrader is reviewed

The threat model, the controls and the known residual risks are in the
[security review](README.md#security-review). `tests/security.py` checks each control, and GitHub
Actions runs it on every change.
