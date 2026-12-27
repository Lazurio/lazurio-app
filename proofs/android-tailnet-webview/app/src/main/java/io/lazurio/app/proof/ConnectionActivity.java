package io.lazurio.app.proof;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.net.Network;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;
import java.util.Random;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import lazurio.app.helper.v1.Helper.HelperMessage;
import lazurio.app.tailnet.v1.Tailnet.NodeState;
import lazurio.app.tailnet.v1.Tailnet.ProxyEndpoint;
import okhttp3.Credentials;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/**
 * The connection trial's app: one WebView over the helper's proxy, which the trial's script drives
 * with broadcasts over adb (proofs/phone-connection/drive.py). It does nothing on its own that a
 * trial did not ask for, so each run shows what breaks without it. Every step goes to the log
 * under LazurioTrial. The pages get no bridge into the app.
 */
public final class ConnectionActivity extends Activity {
    private static final String TAG = "LazurioTrial";
    private static final String COMMAND = "io.lazurio.app.proof.TRIAL";
    private static final int BLOB_CHUNK = 3 << 20;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService work = Executors.newCachedThreadPool();
    private FrameLayout root;
    private WebView web;
    private TailnetHelper helper;
    private ProxyEndpoint proxy;
    private int proxyPort;
    private JSONObject tailnet;
    private String page;
    private boolean loaded;
    private boolean fileHandlers;
    private boolean tellNetwork;
    private int passwordAnswers;
    private long startedAt;
    private BroadcastReceiver commands;
    private ConnectivityManager.NetworkCallback networkCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        startedAt = System.currentTimeMillis();
        note("created");
        root = new FrameLayout(this);
        root.setFitsSystemWindows(true);
        setContentView(root);
        page = getIntent().getStringExtra("page");
        fileHandlers = getIntent().getBooleanExtra("fileHandlers", false);
        tellNetwork = getIntent().getBooleanExtra("tellNetwork", false);
        addWebView();
        commands = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                command(intent.getStringExtra("do"), intent.getStringExtra("with"));
            }
        };
        registerReceiver(commands, new IntentFilter(COMMAND), Context.RECEIVER_EXPORTED);
        watchStandstill();
        watchNetwork();
        try (InputStream in = getAssets().open("tailnets/proof.json")) {
            tailnet = new JSONObject(new String(in.readAllBytes(), StandardCharsets.UTF_8));
            startHelper();
        } catch (Exception error) {
            note("start failed: " + error);
        }
    }

    private void command(String name, String with) {
        note("command " + name + (with == null ? "" : " " + with));
        switch (name) {
            case "helper":
                work.execute(() -> note("helper answered: " + tellHelper(with)));
                break;
            case "set-proxy":
                proxyPort = Integer.parseInt(with);
                applyProxy(() -> note("proxy setting now 127.0.0.1:" + proxyPort));
                break;
            case "clear-proxy":
                ProxyController.getInstance().clearProxyOverride(main::post, () -> note("proxy setting cleared"));
                break;
            case "prime":
                // A request of the page itself, for which the WebView does ask the app for the
                // proxy's password.
                web.evaluateJavascript("fetch('/health',{cache:'no-store'}).catch(()=>{});0", null);
                break;
            case "wake":
                // One request for the password, then the event on which the Chat connects at once.
                web.evaluateJavascript("fetch('/health',{cache:'no-store'}).catch(()=>{})"
                        + ".then(()=>document.dispatchEvent(new Event('visibilitychange')));0", null);
                break;
            case "look":
                web.evaluateJavascript("window.trialState ? trialState() : 'no state'",
                        result -> note("page says: " + result));
                break;
            case "reload":
                web.reload();
                break;
            case "recreate":
                root.removeView(web);
                web.destroy();
                addWebView();
                web.loadUrl(page);
                break;
            case "kill-helper":
                helper.kill();
                break;
            case "start-helper":
                try {
                    startHelper();
                } catch (Exception error) {
                    note("helper start failed: " + error);
                }
                break;
            default:
                note("unknown command " + name);
        }
    }

    private void startHelper() throws Exception {
        File extraCa = new File(getCacheDir(), "proof_ca.pem");
        try (InputStream in = getResources().openRawResource(R.raw.proof_ca)) {
            java.nio.file.Files.copy(in, extraCa.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
        helper = TailnetHelper.start(new File(getApplicationInfo().nativeLibraryDir), getCacheDir(),
                extraCa.getAbsolutePath(), controlSocket(), new TailnetHelper.Listener() {
                    @Override
                    public void onMessage(HelperMessage message) {
                        main.post(() -> handle(message));
                    }

                    @Override
                    public void onEnded(String reason) {
                        note("helper ended: " + reason);
                    }
                });
    }

    private File controlSocket() {
        return new File(getFilesDir(), "trial.sock");
    }

    /** One command to the trial's control socket in the helper, one line of JSON back. */
    private String tellHelper(String line) {
        try (LocalSocket socket = new LocalSocket()) {
            socket.connect(new LocalSocketAddress(controlSocket().getAbsolutePath(),
                    LocalSocketAddress.Namespace.FILESYSTEM));
            socket.getOutputStream().write((line + "\n").getBytes(StandardCharsets.UTF_8));
            return new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))
                    .readLine();
        } catch (IOException error) {
            return "{\"error\":\"" + error.getMessage() + "\"}";
        }
    }

    private void handle(HelperMessage message) {
        switch (message.getKindCase()) {
            case PROXY_ENDPOINT:
                proxy = message.getProxyEndpoint();
                proxyPort = proxy.getPort();
                note("proxy on 127.0.0.1:" + proxyPort);
                applyProxy(this::startNode);
                break;
            case NODE_STATE:
                onNodeState(message.getNodeState());
                break;
            case FAILURE:
                note("helper failure: " + message.getFailure().getMessage());
                break;
            default:
                break;
        }
    }

    private void applyProxy(Runnable done) {
        try {
            ProxyConfig.Builder builder = new ProxyConfig.Builder()
                    .addProxyRule("127.0.0.1:" + proxyPort)
                    .setReverseBypassEnabled(true);
            JSONArray domains = tailnet.getJSONArray("domains");
            for (int i = 0; i < domains.length(); i++) {
                builder.addBypassRule("*." + domains.getString(i));
            }
            ProxyController.getInstance().setProxyOverride(builder.build(), main::post, done);
        } catch (Exception error) {
            note("proxy setting failed: " + error);
        }
    }

    private void startNode() {
        try {
            String name = tailnet.getString("tailnet");
            File tailnets = new File(getFilesDir(), "tailnets");
            File sealedKey = new File(tailnets, name + ".key");
            note("node state " + (sealedKey.exists() ? "kept from an earlier start" : "new"));
            byte[] stateKey = StateKeys.stateKeyFor(sealedKey);
            helper.startNode(name, tailnet.getString("controlUrl"), "lazurio-app-trial", new File(tailnets, name),
                    List.of(tailnet.getJSONArray("domains").getString(0)), stateKey);
        } catch (Exception error) {
            note("node start failed: " + error);
        }
    }

    private void onNodeState(NodeState state) {
        note("node " + state.getStateCase() + " after " + (System.currentTimeMillis() - startedAt) + " ms");
        if (state.getStateCase() == NodeState.StateCase.NEEDS_LOGIN) {
            // The test control server confirms the sign-in when its page opens.
            web.loadUrl(state.getNeedsLogin().getLoginUrl());
        } else if (state.getStateCase() == NodeState.StateCase.RUNNING && !loaded) {
            loaded = true;
            note("loading " + page);
            web.loadUrl(page);
        }
    }

    private void addWebView() {
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedHttpAuthRequest(WebView view, HttpAuthHandler handler, String host, String realm) {
                String name = host.contains(":") ? host.substring(0, host.lastIndexOf(':')) : host;
                if (proxy != null && "127.0.0.1".equals(name) && "Lazurio App".equals(realm)) {
                    passwordAnswers++;
                    note("proxy password asked from " + host + ", answer " + passwordAnswers);
                    handler.proceed(proxy.getUsername(), proxy.getPassword());
                    return;
                }
                handler.cancel();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                note("page finished: " + Uri.parse(url).getPath());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                note("request failed: " + request.getUrl().getPath() + " " + error.getErrorCode() + " "
                        + error.getDescription());
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                note("http " + response.getStatusCode() + ": " + request.getUrl().getPath());
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                note("certificate refused: " + error);
                handler.cancel();
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                note("renderer gone, crashed " + detail.didCrash());
                return false;
            }
        });
        if (fileHandlers) {
            web.setWebChromeClient(new WebChromeClient() {
                @Override
                public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                    note("file chooser asked");
                    work.execute(() -> chooseTrialFile(callback));
                    return true;
                }
            });
            web.setDownloadListener((url, agent, disposition, type, length) -> {
                note("download asked: " + Uri.parse(url).getScheme() + " " + type + " " + length);
                work.execute(() -> {
                    try {
                        if (url.startsWith("blob:")) {
                            main.post(() -> readBlob(url));
                        } else {
                            tryDownloadManager(url);
                            download(url);
                        }
                    } catch (Exception error) {
                        note("download failed: " + error);
                    }
                });
            });
        }
    }

    /** Stands in for the system's picker: gives the page a 50 MB file the app has just made. */
    private void chooseTrialFile(ValueCallback<Uri[]> callback) {
        try {
            File file = new File(getCacheDir(), "trial-upload.bin");
            byte[] block = new byte[1 << 20];
            Random random = new Random(1);
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (OutputStream out = new FileOutputStream(file)) {
                for (int i = 0; i < 50; i++) {
                    random.nextBytes(block);
                    digest.update(block);
                    out.write(block);
                }
            }
            note("upload file sha256 " + hex(digest.digest()));
            main.post(() -> callback.onReceiveValue(new Uri[] {Uri.fromFile(file)}));
        } catch (Exception error) {
            note("upload file failed: " + error);
            main.post(() -> callback.onReceiveValue(null));
        }
    }

    /** The system's DownloadManager is another app: it knows neither our proxy nor the tailnet. */
    private void tryDownloadManager(String url) {
        try {
            DownloadManager manager = getSystemService(DownloadManager.class);
            long id = manager.enqueue(new DownloadManager.Request(Uri.parse(url))
                    .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url)));
            main.postDelayed(() -> {
                try (android.database.Cursor row = manager.query(new DownloadManager.Query().setFilterById(id))) {
                    if (row.moveToFirst()) {
                        note("DownloadManager after 15 s: status "
                                + row.getInt(row.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS)) + " reason "
                                + row.getInt(row.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON)) + " bytes "
                                + row.getLong(row.getColumnIndexOrThrow(
                                        DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)));
                    }
                }
                manager.remove(id);
            }, 15_000);
        } catch (Exception error) {
            note("DownloadManager refused: " + error);
        }
    }

    /** Downloads through the helper's proxy with its password and the page's own cookies. */
    private void download(String url) throws Exception {
        InetSocketAddress address = InetSocketAddress.createUnresolved("127.0.0.1", proxyPort);
        String cookies = CookieManager.getInstance().getCookie(url);
        // First the system's own client: it repeats a CONNECT with the password on the connection
        // on which the proxy answered 407, which Go's server has closed by then.
        java.net.Authenticator.setDefault(new java.net.Authenticator() {
            @Override
            protected java.net.PasswordAuthentication getPasswordAuthentication() {
                return getRequestorType() == RequestorType.PROXY
                        ? new java.net.PasswordAuthentication(proxy.getUsername(), proxy.getPassword().toCharArray())
                        : null;
            }
        });
        try {
            HttpURLConnection connection =
                    (HttpURLConnection) new URL(url).openConnection(new Proxy(Proxy.Type.HTTP, address));
            connection.setRequestProperty("Cookie", cookies);
            note("HttpURLConnection: http " + connection.getResponseCode());
            connection.disconnect();
        } catch (IOException error) {
            note("HttpURLConnection: " + error);
        }
        long started = System.currentTimeMillis();
        OkHttpClient client = new OkHttpClient.Builder()
                .proxy(new Proxy(Proxy.Type.HTTP, address))
                .proxyAuthenticator((route, response) -> response.request().header("Proxy-Authorization") != null
                        ? null
                        : response.request().newBuilder().header("Proxy-Authorization",
                                Credentials.basic(proxy.getUsername(), proxy.getPassword())).build())
                .build();
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        long size = 0;
        try (Response response = client.newCall(new Request.Builder().url(url).header("Cookie", cookies).build())
                .execute();
                InputStream in = response.body().byteStream();
                OutputStream out = new FileOutputStream(new File(getCacheDir(), "trial-link.bin"))) {
            byte[] buffer = new byte[1 << 16];
            int n;
            while ((n = in.read(buffer)) > 0) {
                digest.update(buffer, 0, n);
                out.write(buffer, 0, n);
                size += n;
            }
            note("download link done: http " + response.code() + " bytes " + size + " sha256 "
                    + hex(digest.digest()) + " ms " + (System.currentTimeMillis() - started));
        }
    }

    /**
     * A blob lives only in the page, so the app asks the page for it: it starts a read there and
     * takes the bytes over in parts as the results of its own evaluateJavascript calls. The page
     * gets nothing it could call.
     */
    private void readBlob(String url) {
        long started = System.currentTimeMillis();
        String begin = "(()=>{const s=self.__trialBlob={};fetch(" + JSONObject.quote(url)
                + ").then(r=>r.blob()).then(b=>{s.blob=b;s.size=b.size}).catch(e=>{s.error=String(e)});return 0})()";
        web.evaluateJavascript(begin, ignored -> main.postDelayed(() -> waitForBlob(started, 0), 50));
    }

    private void waitForBlob(long started, int tries) {
        web.evaluateJavascript("__trialBlob.error??__trialBlob.size??-1", value -> {
            if (value.startsWith("\"") || tries > 200) {
                note("download blob failed: " + value);
            } else if ("-1".equals(value)) {
                main.postDelayed(() -> waitForBlob(started, tries + 1), 50);
            } else {
                try {
                    takeBlob(started, Long.parseLong(value), 0, MessageDigest.getInstance("SHA-256"),
                            new FileOutputStream(new File(getCacheDir(), "trial-blob.bin")));
                } catch (Exception error) {
                    note("download blob failed: " + error);
                }
            }
        });
    }

    private void takeBlob(long started, long size, long offset, MessageDigest digest, OutputStream out) {
        String ask = "(()=>{const s=__trialBlob;s.part=undefined;const r=new FileReader();"
                + "r.onload=()=>{s.part=r.result.slice(r.result.indexOf(',')+1)};r.readAsDataURL(s.blob.slice("
                + offset + "," + (offset + BLOB_CHUNK) + "));return 0})()";
        web.evaluateJavascript(ask, ignored -> takePart(started, size, offset, digest, out));
    }

    private void takePart(long started, long size, long offset, MessageDigest digest, OutputStream out) {
        web.evaluateJavascript("__trialBlob.part??null", value -> {
            if ("null".equals(value)) {
                main.postDelayed(() -> takePart(started, size, offset, digest, out), 5);
                return;
            }
            try {
                byte[] part = Base64.decode(value.substring(1, value.length() - 1), Base64.DEFAULT);
                digest.update(part);
                out.write(part);
                long next = offset + part.length;
                if (next < size) {
                    takeBlob(started, size, next, digest, out);
                    return;
                }
                out.close();
                web.evaluateJavascript("delete self.__trialBlob", null);
                note("download blob done: bytes " + next + " sha256 " + hex(digest.digest()) + " ms "
                        + (System.currentTimeMillis() - started));
            } catch (Exception error) {
                note("download blob failed: " + error);
            }
        });
    }

    /** Notes each change of the default network and, when the trial asks, tells the helper. */
    private void watchNetwork() {
        ConnectivityManager manager = getSystemService(ConnectivityManager.class);
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                changed("available " + network);
            }

            @Override
            public void onLost(Network network) {
                changed("lost " + network);
            }

            @Override
            public void onLinkPropertiesChanged(Network network, LinkProperties properties) {
                changed("link " + properties.getInterfaceName());
            }

            @Override
            public void onBlockedStatusChanged(Network network, boolean blocked) {
                note("network " + (blocked ? "blocked for this app by the system" : "allowed for this app"));
            }

            private void changed(String what) {
                note("network " + what);
                if (tellNetwork && helper != null) {
                    work.execute(() -> note("told the helper: " + tellHelper("network-changed")));
                }
            }
        };
        manager.registerDefaultNetworkCallback(networkCallback);
    }

    /** Writes a line whenever this process stood still for over 3 seconds: frozen or suspended. */
    private void watchStandstill() {
        Thread watch = new Thread(() -> {
            long last = System.currentTimeMillis();
            while (true) {
                try {
                    Thread.sleep(500);
                } catch (InterruptedException ended) {
                    return;
                }
                long now = System.currentTimeMillis();
                if (now - last > 3000) {
                    try (FileOutputStream out = new FileOutputStream(new File(getFilesDir(), "standstill-app.txt"),
                            true)) {
                        out.write((last + " " + now + "\n").getBytes(StandardCharsets.UTF_8));
                    } catch (IOException ignored) {
                        // The next standstill is written again.
                    }
                }
                last = now;
            }
        }, "standstill");
        watch.setDaemon(true);
        watch.start();
    }

    private static String hex(byte[] bytes) {
        StringBuilder text = new StringBuilder();
        for (byte b : bytes) {
            text.append(String.format("%02x", b));
        }
        return text.toString();
    }

    private static void note(String line) {
        Log.i(TAG, line);
    }

    @Override
    protected void onPause() {
        super.onPause();
        note("paused");
    }

    @Override
    protected void onStop() {
        super.onStop();
        note("stopped");
    }

    @Override
    protected void onResume() {
        super.onResume();
        note("resumed");
    }

    @Override
    protected void onDestroy() {
        note("destroyed");
        unregisterReceiver(commands);
        getSystemService(ConnectivityManager.class).unregisterNetworkCallback(networkCallback);
        if (helper != null) {
            helper.shutdown();
        }
        super.onDestroy();
    }
}
