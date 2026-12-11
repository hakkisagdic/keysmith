# OpenAI .NET SDK conformance

Calls a keysmith gateway's `/v1/chat/completions` with the official `OpenAI` NuGet package
(pinned to 2.1.0) once non-streamed and once streamed with `include_usage`, then prints the
parsed token counts. The SDK requires every count to be a number, so an unknown-usage answer
that writes null fails here with `requires an element of type 'Number'`.

Run with `KS_BASE_URL=https://gateway/v1 KS_KEY=ks_… KS_MODEL=<model> dotnet run` (NuGet restore
needs network access).
