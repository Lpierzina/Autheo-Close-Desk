# Deal vault, backup, and recovery

Professional saved deals are encrypted and kept in the current browser profile, on the Close Desk site where they were created. Signing in on a new computer, profile, or site does not copy them. Keep a backup before clearing site data, switching browsers, or deleting a deal. The Free workspace does not save reconciliations.

## Save and resume work

1. Sign in with Professional and open **My Deals**. Set up the vault with a passphrase of at least 12 characters. Use a long, unique passphrase and keep it in a password manager.
2. Select **New deal** to open a blank reconciliation, or choose **Save as new deal** above an existing reconciliation. Use **Save changes** as you work. No changes are saved automatically.
3. Use **Open** on the dashboard to resume the last saved version. **Rename** changes the dashboard label; change the deal name in the reconciliation editor to change export filenames.
4. **Archive** frees an active slot without deleting the deal. Unarchive it to open it again. The active limit is set by the plan (at most ten). **Delete** removes the saved deal from this browser; existing backup files are unaffected.

Locking the vault, signing out, losing Professional access, or going 15 minutes without activity clears the unlocked workspace, including unsaved edits. Unlock to resume your last saved version. If another tab changes the same deal, refresh the dashboard and reopen the saved version, or save your current work as a new deal. Stale writes cannot replace newer saved versions.

## Make a portable backup

From the dashboard, use **Back up** on one deal or **Back up all** to include all saved active and archived deals. Backups exclude unsaved edits. Choose and confirm a backup passphrase. It can differ from the vault passphrase. Keep the `.closedesk` file somewhere you control, and keep the passphrase separately. Do not rely on an untested backup: restore it into a different browser profile and check that the expected deals open.

Close Desk limits an individual deal snapshot to 48 MiB and a vault to 100 saved deals including archives. The total vault limit is just under 96 MiB so a full backup fits the 96 MiB unencoded payload limit (about 128 MiB in the downloaded file). Browser quotas can be lower.

## Recover saved deals

1. On the destination browser or profile, sign in with Professional. Set up a new local vault if you do not already have one, or unlock the destination vault.
2. Select **Restore backup**, choose the `.closedesk` file, and enter the passphrase used when making that file.
3. Restore adds new copies; it never replaces existing deals. If the restored active deals would exceed the plan limit, archive some existing deals or choose **Restore every deal as archived**. If the backup is unreadable, modified, unsupported, or contains an invalid deal, nothing from it is imported.
4. Open an active restored deal to verify its reconciliation. If space is limited, only unarchive the deals you need to open.

If you forget the vault passphrase, neither Autheo nor your login provider can unlock the encrypted data. If you have a backup and its passphrase, restore it into a new browser profile. If you forget the backup passphrase, that backup cannot be used. If you are still able to unlock the original vault, create another backup. Without the relevant passphrase and the encrypted data, the saved work cannot be recovered.

## What encryption covers

Close Desk creates a random AES-256-GCM data key for each local vault and for each exported backup. The data key is wrapped under a key derived from the passphrase using PBKDF2-SHA256 with a random salt and 600,000 iterations. Encryption uses a fresh random IV on each operation and authenticates which encrypted record, vault revision, or backup format the data belongs to. No raw key or passphrase is saved. Browser storage contains the encrypted catalog and reconciliation snapshots, along with version information, ciphertext lengths and opaque identifiers; deal labels, CSV data, review decisions, status, and approval details are encrypted. The account namespace is derived from the signed-in account identifier; it is not a substitute for encryption. An unlocked vault is not protected from someone with access to that browser session or from compromised software on that device.

Reconciliation downloads such as the ownership register CSV are **not** encrypted backups. Secure them yourself. Locking revokes in-memory download URLs; it does not remove files already downloaded.
