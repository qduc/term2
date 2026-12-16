# Persistent personal server

On Linux with a working systemd user manager, or macOS with a logged-in GUI
launchd domain, the packaged web build can run the personal server in the
background. Register this machine interactively first with `term2 --login-connect`;
the service does not perform interactive registration. Installation is opt-in:

```text
term2 --server install
term2 --server status
term2 --server stop
term2 --server uninstall
```

Install starts the service and configures it to start with the user manager.
Stop does not uninstall it, so it can start again at the next user login.
Uninstall stops it and removes the service definition, but keeps the machine
registration. To remove that local credential separately, run
`term2 --logout-connect`; revoke the machine on the account page as well.

The service launches the installed Node executable and packaged CLI with
`--server`, using the configuration directory and PATH captured at install time.
It does not accept custom server flags. Reinstall after moving or upgrading the
installation if those paths change. Linux persistence after logout requires a
user manager configured to remain active (for example, systemd lingering);
macOS runs it in the logged-in GUI domain. The server grants the registered
account remote control while running; protect the account and host credentials.

The service definition is installed in the user's systemd configuration or
`~/Library/LaunchAgents`, never the system service directory. An existing
unrelated file at the service path is not overwritten or removed. If manager
activation fails, inspect the error and use uninstall before retrying.
