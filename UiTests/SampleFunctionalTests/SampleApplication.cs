extern alias Sample;

using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Reflection;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;

#if FUNCTIONAL_API_MYORG
using SampleEntry = Sample::TodoListService.Startup;
#elif FUNCTIONAL_API_ANYORG
using SampleEntry = Sample::ToDoListService.Startup;
#elif FUNCTIONAL_CLIENT_ANYORG
using SampleEntry = Sample::ToDoListClient.Startup;
#elif FUNCTIONAL_BFF
using SampleEntry = Sample::TodoListBFF.Controllers.ProfileController;
#elif FUNCTIONAL_HYBRID
using SampleEntry = Sample::WebApp_OpenIDConnect_DotNet.Controllers.HomeController;
#else
using SampleEntry = Sample::WebApp_OpenIDConnect_DotNet.Startup;
#endif

namespace SampleFunctionalTests;

public sealed class SampleApplication : WebApplicationFactory<SampleEntry>
{
    public const string Tenant = "11111111-1111-1111-1111-111111111111";
    public const string ClientId = "22222222-2222-2222-2222-222222222222";
    public const string UserId = "33333333-3333-3333-3333-333333333333";
    public const string AdminGroup = "44444444-4444-4444-4444-444444444444";
    public const string MemberGroup = "55555555-5555-5555-5555-555555555555";
    public const string DisplayName = "Functional User";
    public const string Issuer = $"https://login.microsoftonline.com/{Tenant}/v2.0";
    private readonly RSA rsa = RSA.Create(2048);
    private readonly HttpClient graphHttp = new(new ExternalNetworkStub());

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        var project = typeof(SampleApplication).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .Single(attribute => attribute.Key == "SampleProject").Value!;
        builder.UseContentRoot(Path.GetDirectoryName(project)!);
        builder.UseEnvironment("Development");
        builder.ConfigureLogging(logging => logging.ClearProviders());
        builder.ConfigureAppConfiguration((_, configuration) => configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AzureAd:Instance"] = "https://login.microsoftonline.com/",
            ["AzureAd:TenantId"] = Tenant,
            ["AzureAd:ClientId"] = ClientId,
            ["AzureAd:ClientSecret"] = "synthetic-functional-test-only",
            ["AzureAd:CallbackPath"] = "/signin-oidc",
            ["AzureAd:AllowedTenants:0"] = Tenant,
            ["DownstreamApi:BaseUrl"] = "https://graph.microsoft.com/v1.0",
            ["DownstreamApi:Scopes"] = "User.Read",
            ["GraphAPI:BaseUrl"] = "https://graph.microsoft.com/v1.0",
            ["GraphAPI:Scopes"] = "User.Read",
            ["Groups:GroupAdmin"] = AdminGroup,
            ["Groups:GroupMember"] = MemberGroup,
            ["TodoList:BaseUrl"] = "https://api.example.invalid/",
            ["TodoList:Scopes:0"] = $"api://{ClientId}/ToDoList.ReadWrite",
            ["TodoList:TodoListServiceScope"] = $"api://{ClientId}/ToDoList.ReadWrite",
            ["TodoList:TodoListServiceBaseAddress"] = "https://api.example.invalid/",
            ["TodoList:TodoListServiceAppId"] = ClientId,
            ["RedirectUri"] = "https://localhost/",
            ["TodoList:AdminConsentRedirectApi"] = "https://localhost/"
        }));
        builder.ConfigureTestServices(services =>
        {
            services.AddSingleton<IHttpMessageHandlerBuilderFilter, RejectExternalNetworkFilter>();
            services.PostConfigureAll<OpenIdConnectOptions>(options =>
            {
                options.ConfigurationManager = new StaticConfigurationManager<OpenIdConnectConfiguration>(Metadata());
                options.Backchannel = new HttpClient(new ExternalNetworkStub());
            });
            services.PostConfigureAll<JwtBearerOptions>(options =>
            {
                options.ConfigurationManager = new StaticConfigurationManager<OpenIdConnectConfiguration>(Metadata());
                options.BackchannelHttpHandler = new ExternalNetworkStub();
                options.MapInboundClaims = false;
                options.TokenValidationParameters.ValidAudience = ClientId;
                options.TokenValidationParameters.IssuerValidator = (issuer, _, _) =>
                    issuer == Issuer ? issuer : throw new SecurityTokenInvalidIssuerException("Unexpected synthetic issuer.");
            });
#if FUNCTIONAL_BFF || FUNCTIONAL_GROUPS
            services.RemoveAll<Microsoft.Graph.GraphServiceClient>();
            services.AddSingleton(new Microsoft.Graph.GraphServiceClient(
                graphHttp, new Microsoft.Kiota.Abstractions.Authentication.AnonymousAuthenticationProvider()));
#endif
        });
    }

    private OpenIdConnectConfiguration Metadata()
    {
        var metadata = new OpenIdConnectConfiguration
        {
            Issuer = Issuer,
            AuthorizationEndpoint = "https://identity.example.invalid/authorize",
            TokenEndpoint = "https://identity.example.invalid/token"
        };
        metadata.SigningKeys.Add(new RsaSecurityKey(rsa) { KeyId = "functional-key" });
        return metadata;
    }

    public HttpClient AnonymousClient() => CreateClient(new()
    {
        BaseAddress = new Uri("https://localhost"),
        AllowAutoRedirect = false,
        HandleCookies = false
    });

    public HttpClient CookieClient(params Claim[] additionalClaims)
    {
        var client = AnonymousClient();
        var options = Services.GetRequiredService<IOptionsMonitor<CookieAuthenticationOptions>>()
            .Get(CookieAuthenticationDefaults.AuthenticationScheme);
        var identity = new ClaimsIdentity(Claims().Concat(additionalClaims),
            CookieAuthenticationDefaults.AuthenticationScheme, "name",
#if FUNCTIONAL_GROUPS
            "groups"
#else
            "roles"
#endif
        );
        var ticket = new AuthenticationTicket(new ClaimsPrincipal(identity),
            new AuthenticationProperties { ExpiresUtc = DateTimeOffset.UtcNow.AddMinutes(5) },
            CookieAuthenticationDefaults.AuthenticationScheme);
        client.DefaultRequestHeaders.Add("Cookie", $"{options.Cookie.Name}={options.TicketDataFormat.Protect(ticket)}");
        return client;
    }

    public string Token(string scope = "ToDoList.ReadWrite", string user = UserId, bool invalidSignature = false)
    {
        using var otherRsa = invalidSignature ? RSA.Create(2048) : null;
        var key = new RsaSecurityKey(otherRsa ?? rsa) { KeyId = "functional-key" };
        var claims = Claims(user).Append(new Claim("scp", scope));
        return new JwtSecurityTokenHandler().WriteToken(new JwtSecurityToken(
            Issuer, ClientId, claims, DateTime.UtcNow.AddMinutes(-1), DateTime.UtcNow.AddMinutes(5),
            new SigningCredentials(key, SecurityAlgorithms.RsaSha256)));
    }

    private static IEnumerable<Claim> Claims(string user = UserId) =>
    [
        new("sub", user), new("oid", user), new("tid", Tenant), new("name", DisplayName),
        new("preferred_username", "functional@example.invalid"), new("ver", "2.0")
    ];

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (disposing)
        {
            graphHttp.Dispose();
            rsa.Dispose();
        }
    }
}

internal sealed class ExternalNetworkStub : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (request.Method == HttpMethod.Get && request.RequestUri?.GetLeftPart(UriPartial.Path) == "https://graph.microsoft.com/v1.0/me")
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    $$"""{"@odata.context":"https://graph.microsoft.com/v1.0/$metadata#users/$entity","id":"{{SampleApplication.UserId}}","displayName":"{{SampleApplication.DisplayName}}","userPrincipalName":"functional@example.invalid"}""",
                    Encoding.UTF8, "application/json")
            });
        throw new InvalidOperationException($"Unexpected external network request in functional test: {request.Method} {request.RequestUri?.GetLeftPart(UriPartial.Path)}.");
    }
}

internal sealed class RejectExternalNetworkFilter : IHttpMessageHandlerBuilderFilter
{
    public Action<HttpMessageHandlerBuilder> Configure(Action<HttpMessageHandlerBuilder> next) => builder =>
    {
        next(builder);
        builder.PrimaryHandler.Dispose();
        builder.PrimaryHandler = new ExternalNetworkStub();
    };
}
