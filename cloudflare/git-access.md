# Read and edit an Overleaf project through Git

Open the project in Overleaf and select **Integrations → Git**. Copy the clone command.
In [Overleaf Account Settings](https://www.overleaf.com/user/settings), generate a Git
authentication token. Enter the clone command and token on your private MCP setup page,
then click **Connect with Git**. A setup URL ending in `#git-project=<project ID>`
prefills the project field. The server verifies a document read before saving the encrypted
credential. To disconnect, remove the saved connection. To revoke the token, delete it
in Overleaf Account Settings.

The token grants the same Git access across projects that the collaborator already has.
The Worker uses Git only for the selected project. It uses a
temporary, request-local snapshot of the current branch tip. Each document operation sees
one snapshot. Transfers are limited to 20 MiB, trees to 10,000 entries, and text files
to 200,000 characters. Git omits Overleaf's compile settings and live track-changes state.
For full-document reads, specify the main TeX path if it is not `main.tex` and there are
multiple candidates. An existing Git connection also supports `create_file`, `write_file` and `write_section` if
Overleaf grants push access. Use a fresh file revision for edits. Each change commits one text
file to the existing branch and verifies the remote result. An intervening edit stops the push.
Tracked changes and Overleaf compilation are unavailable over Git. Viewer links remain read-only.

For a local TeX build, read PDF, PNG and JPEG assets with `read_file`. Decode its base64 `content`. If `nextByteOffset` is present, pass it as `byteOffset` on the next read and verify the same revision before joining the bytes.

Use `create_file` with `imageBase64` and a new project-relative `.png` path to add a PNG image. Omit `content`. The Git account must already have push access. The limit is 192000 decoded bytes, and existing files cannot be replaced this way. Verify the result with the tree blob hash or by reading its bytes. No URL fetch or local filesystem access is involved.
