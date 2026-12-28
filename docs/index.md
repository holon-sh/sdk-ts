Every function, option and type of [`holon-sh`](https://www.npmjs.com/package/holon-sh). To build your first app, start
with the [guide](https://holonlabs.ai/docs/), and come here for the details.

```sh
npm install holon-sh
```

| To | Use |
| --- | --- |
| Make an app, with a page, resources or prompts | {@link "holon-sh".App | App}, {@link "holon-sh".AppConfig | AppConfig} |
| Declare a function that callers wait for | {@link "holon-sh".FnDeclarator | app.fn} |
| Declare work that outlives a request | {@link "holon-sh".TaskDeclarator | app.task} |
| Tell subscribers what happened | {@link "holon-sh".EventDeclarator | app.event} |
| Say that something changed, to those who watch | {@link "holon-sh".App.changed | app.changed} |
| Ask before a function runs | {@link "holon-sh".ask | ask} |
| Know who is calling | {@link "holon-sh".context | context} |
| Tell the caller what went wrong | {@link "holon-sh".ToolError | ToolError} |
| Limit what a function takes | {@link "holon-sh".MaxLength | MaxLength}, {@link "holon-sh".MaxSize | MaxSize} and others |
| Call another app, or watch it | {@link "holon-sh/runtime".HolonApps | apps}, {@link "holon-sh/runtime".AppClient | AppClient}, from the generated `#holon-sh` |
| Handle a call that was refused | {@link "holon-sh/runtime".ToolCallError | ToolCallError}, from `holon-sh/runtime` |
| Call an app's functions in a test | {@link "holon-sh/testing".testApp | testApp}, from `holon-sh/testing` |
| Run an app without Holon | {@link "holon-sh/serve".serve | serve}, from `holon-sh/serve` |

A page that calls an app from the browser uses [`holon-ui`](https://holon-sh.github.io/sdk-ui/). There are references for
[Python](https://holon-sh.github.io/sdk-py/) and [Go](https://pkg.go.dev/github.com/holon-sh/sdk-go) too.
