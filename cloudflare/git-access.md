# Read an Overleaf project through Git

Open the project in Overleaf and select **Integrations → Git**. Copy the clone command.
In [Overleaf Account Settings](https://www.overleaf.com/user/settings), generate a Git
authentication token. Enter the clone command and token on your private MCP setup page,
then click **Connect with Git**. A setup URL ending in `#git-project=<project ID>`
prefills the project field. The server verifies a document read before saving the encrypted
credential. To disconnect, remove the saved connection. To revoke the token, delete it
in Overleaf Account Settings.

The token grants the same Git access across projects that the collaborator already has.
The Worker restricts requests to Git's download service for the selected project. It uses a
temporary, request-local snapshot of the current branch tip. Each document operation sees
one snapshot. Transfers are limited to 20 MiB, trees to 10,000 entries, and text files
to 200,000 characters. Git omits Overleaf's compile settings and live track-changes state.
For full-document reads, specify the main TeX path if it is not `main.tex` and there are
multiple candidates. This mode supports reading only.
