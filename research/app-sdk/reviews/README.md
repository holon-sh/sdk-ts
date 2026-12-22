# Reviewer reports

Each report is one independent reviewer's final answer, word for word. The only edits are that scratch-directory paths
are shown as `<scratch>`. The reviewers' working files were in a temporary directory and are not kept; what they ran
is described in each report, and the two interface candidates they left are in [../candidates](../candidates).

Every reviewer was given the claims to attack and the prototype as it stood, and was asked to break it, not to
confirm it. Second-round reviewers were also asked to write real code with the interface and to judge how sloppy or
dishonest the cheapest passing code looks.

| Report | Round | Reviewed | Subject |
|---|---|---|---|
| [00](00-round-0-v1-errors-and-leaks.md) | 0 | Version 1 | Reward hacking, leaks, confirm |
| [01](01-round-0-v1-ergonomics.md) | 0 | Version 1 | Ergonomics against the raw SDK |
| [02](02-round-0-v1-compatibility.md) | 0 | Version 1 | Compatibility with the CLI and raw apps |
| [03](03-round-1-v3-runtime.md) | 1 | Version 3 | The runtime: guards, errors, results |
| [04](04-round-1-v3-ergonomics.md) | 1 | Version 3 | Ergonomics and the write-up's claims |
| [05](05-round-1-v3-schema-reader.md) | 1 | Version 3 | Schemas read from types |
| [06](06-round-2-v3.1-runtime.md) | 2 | Version 3.1 | The runtime again, with real code |
| [07](07-round-2-v3.1-schema-reader-and-cli.md) | 2 | Version 3.1 | The reader and the CLI, with real code |
| [08](08-round-2-v3.1-developer-experience.md) | 2 | Version 3.1 | The same app built twice, and the write-up |
| [09](09-round-2-v3.1-python.md) | 2 | Version 3.1 | The Python layer |

No report covers version 3.2. What each second-round finding became is in [../STATUS.md](../STATUS.md).

A report's claim numbers (C1, C5 and so on) refer to the list of claims that reviewer was handed, which differed by
round. The reports restate each claim where they judge it.
