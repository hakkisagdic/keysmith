using OpenAI;
using OpenAI.Chat;
using System.ClientModel;

string Env(string name) =>
    Environment.GetEnvironmentVariable(name) is { Length: > 0 } value
        ? value
        : throw new InvalidOperationException($"{name} is not set");

var baseUrl = Env("KS_BASE_URL");
var key = Env("KS_KEY");
var model = Env("KS_MODEL");

var client = new ChatClient(model, new ApiKeyCredential(key), new OpenAIClientOptions
{
    Endpoint = new Uri(baseUrl),
});

var messages = new List<ChatMessage> { new UserChatMessage("Reply with one short word.") };

var plain = await client.CompleteChatAsync(messages);
Print("not streamed", plain.Value.Usage);

var options = new ChatCompletionOptions
{
    StreamOptions = new ChatStreamOptions { IncludeUsage = true },
};
ChatTokenUsage? streamedUsage = null;
await foreach (var update in client.CompleteChatStreamingAsync(messages, options))
{
    if (update.Usage is not null) streamedUsage = update.Usage;
}
Print("streamed", streamedUsage);

static void Print(string label, ChatTokenUsage? usage)
{
    if (usage is null)
    {
        Console.WriteLine($"{label}: no usage chunk");
        return;
    }
    Console.WriteLine(
        $"{label}: prompt_tokens={usage.InputTokenCount} completion_tokens={usage.OutputTokenCount} " +
        $"total_tokens={usage.TotalTokenCount} cached_tokens={usage.InputTokenDetails.CachedTokenCount} " +
        $"reasoning_tokens={usage.OutputTokenDetails.ReasoningTokenCount}");
}
