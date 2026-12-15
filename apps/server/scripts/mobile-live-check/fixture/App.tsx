import { useEffect, useState } from "react";
import {
  Alert,
  FlatList,
  Linking,
  Modal,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  ToastAndroid,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import * as Location from "expo-location";
import { WebView } from "react-native-webview";
import { useVideoPlayer, VideoView } from "expo-video";
import { greeting, installScript } from "fixture-greeting";
import { blockedScript } from "fixture-blocked";

type Screen =
  | "home"
  | "form"
  | "modal"
  | "overlay"
  | "media"
  | "actions"
  | "gate"
  | "build"
  | "logged-error"
  | "render-error"
  | "account";
const SCREENS: Screen[] = ["home", "form", "modal", "overlay", "media", "actions", "build"];
// Screens a link opens that have no tab.
const LINK_ONLY: Screen[] = ["gate", "logged-error", "render-error", "account"];

// livefixture://<screen> opens that screen directly; a link to any other screen is ignored.
// livefixture://gate is the home screen behind a full-screen "Update required" interstitial.
// livefixture://logged-error logs a console error and shows its content; livefixture://render-error
// throws while it renders. In a dev build the first brings up a LogBox notice and the second a
// full-screen redbox; in a release build the first logs only and the second crashes the app.
// livefixture://account is a home screen behind a sign-in wall; ?session=<code> signs in directly.
const screenOf = (url: string | null | undefined): Screen | null => {
  if (!url) return null;
  const name = url.replace(/^livefixture:\/\//, "").split(/[/?#]/)[0];
  return ([...SCREENS, ...LINK_ONLY] as string[]).includes(name) ? (name as Screen) : null;
};

// A made-up local test account and session code, checked on the device with no backend. The live
// check binds them to the verifier as secrets, as a real preset binds a dedicated test account.
const TEST_ACCOUNT = ["cellar-tester", "corkscrew-4711"];
const SESSION_CODE = "cellar-door-2468";
const sessionOf = (url: string | null | undefined) =>
  decodeURIComponent(/[?&]session=([^&#]*)/.exec(url ?? "")?.[1] ?? "") === SESSION_CODE;

// How long the app shows its splash (no text, like a native launch screen) before its first
// screen. The live check's slow-start head sets it.
const SPLASH_MS = 0;

const ITEMS = Array.from({ length: 40 }, (_, i) => `Wine number ${i + 1}`);

function Home() {
  return (
    <View style={styles.fill}>
      <Text style={styles.h1}>Cellar list</Text>
      <FlatList
        data={ITEMS}
        keyExtractor={(item) => item}
        renderItem={({ item }) => <Text style={styles.row}>{item}</Text>}
      />
    </View>
  );
}

// What the verifier's build did: the patch-package patch, the install script the repo allows,
// the one it does not, and a variable from the preset's buildEnv that Metro inlines.
function Build() {
  return (
    <View style={styles.pad}>
      <Text style={styles.h1}>Build setup</Text>
      <Text style={styles.row}>{greeting}</Text>
      <Text style={styles.row}>{installScript}</Text>
      <Text style={styles.row}>{blockedScript}</Text>
      <Text style={styles.row}>{`Flavor: ${process.env.EXPO_PUBLIC_FLAVOR ?? "none"}`}</Text>
    </View>
  );
}

function Form() {
  const [name, setName] = useState("");
  const [notes, setNotes] = useState("");
  const [gift, setGift] = useState(false);
  return (
    <ScrollView contentContainerStyle={styles.pad}>
      <Text style={styles.h1}>Add a bottle</Text>
      <Text>Bottle name</Text>
      <TextInput style={styles.input} value={name} onChangeText={setName} placeholder="Name" />
      <Text>Tasting notes</Text>
      <TextInput style={styles.input} value={notes} onChangeText={setNotes} placeholder="Notes" multiline />
      <View style={styles.inline}>
        <Text>Gift</Text>
        <Switch value={gift} onValueChange={setGift} />
      </View>
      <Pressable style={styles.button} onPress={() => Alert.alert("Saved", `Saved ${name || "bottle"}`)}>
        <Text style={styles.buttonText}>Save bottle</Text>
      </Pressable>
    </ScrollView>
  );
}

function ModalScreen({ transparent }: { transparent: boolean }) {
  const [open, setOpen] = useState(true);
  return (
    <View style={styles.fill}>
      <Text style={styles.h1}>{transparent ? "Under the overlay" : "Behind the modal"}</Text>
      <Text style={styles.row}>This text sits under the {transparent ? "overlay" : "modal"}.</Text>
      <Pressable style={styles.button} onPress={() => setOpen(true)}>
        <Text style={styles.buttonText}>Open again</Text>
      </Pressable>
      <Modal visible={open} transparent={transparent} animationType="none" onRequestClose={() => setOpen(false)}>
        {transparent ? (
          // A full-screen wrapper with no content of its own, and a small card in it.
          <View style={styles.scrim}>
            <View style={styles.card}>
              <Text>Overlay card</Text>
              <Pressable onPress={() => setOpen(false)}>
                <Text style={styles.link}>Close overlay</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <SafeAreaView style={styles.fill}>
            <Text style={styles.h1}>Modal content</Text>
            <Pressable onPress={() => setOpen(false)}>
              <Text style={styles.link}>Close modal</Text>
            </Pressable>
          </SafeAreaView>
        )}
      </Modal>
    </View>
  );
}

function Media() {
  const player = useVideoPlayer(require("./assets/clip.mp4"), (p) => {
    p.loop = true;
    p.muted = true;
    p.play();
  });
  return (
    <ScrollView contentContainerStyle={styles.pad}>
      <Text style={styles.h1}>Media</Text>
      <VideoView player={player} style={{ width: 320, height: 240 }} nativeControls={false} />
      <WebView
        style={{ width: 320, height: 160 }}
        originWhitelist={["*"]}
        source={{ html: "<html><body><h1>WebView heading</h1><p>WebView paragraph</p></body></html>" }}
      />
      <WebView style={{ width: 320, height: 80 }} originWhitelist={["*"]} source={{ html: "<html><body></body></html>" }} />
    </ScrollView>
  );
}

function Actions() {
  const [status, setStatus] = useState("idle");
  return (
    <ScrollView contentContainerStyle={styles.pad}>
      <Text style={styles.h1}>Actions</Text>
      <Text>Status: {status}</Text>
      <Pressable style={styles.button} onPress={() => Alert.alert("Fixture alert", "This is an in-app alert.")}>
        <Text style={styles.buttonText}>Show alert</Text>
      </Pressable>
      <Pressable
        style={styles.button}
        onPress={async () => {
          const result = await Location.requestForegroundPermissionsAsync();
          setStatus(`location ${result.status}`);
        }}
      >
        <Text style={styles.buttonText}>Ask for location</Text>
      </Pressable>
      {Platform.OS === "android" ? (
        <Pressable style={styles.button} onPress={() => ToastAndroid.show("Fixture toast", ToastAndroid.LONG)}>
          <Text style={styles.buttonText}>Show toast</Text>
        </Pressable>
      ) : null}
      <Pressable
        style={styles.button}
        onPress={() => {
          // A busy loop on the JS thread; native input still dispatches.
          const end = Date.now() + 15000;
          while (Date.now() < end) {}
          setStatus("busy loop done");
        }}
      >
        <Text style={styles.buttonText}>Block JS 15s</Text>
      </Pressable>
    </ScrollView>
  );
}

function LoggedError() {
  useEffect(() => {
    console.error("Fixture logged error: the price feed is unavailable");
  }, []);
  return (
    <View style={styles.pad}>
      <Text style={styles.h1}>Tasting notes</Text>
      <Text style={styles.row}>Prices are not shown right now.</Text>
    </View>
  );
}

function RenderError(): never {
  throw new Error("Fixture render error: the cellar data is missing");
}

function Account({ signedIn, onSignIn }: { signedIn: boolean; onSignIn: () => void }) {
  const [user, setUser] = useState("");
  const [phrase, setPhrase] = useState("");
  const [error, setError] = useState("");
  if (signedIn)
    return (
      <View style={styles.fill}>
        <Text style={styles.h1}>Signed in</Text>
        <Home />
      </View>
    );
  return (
    <ScrollView contentContainerStyle={styles.pad} keyboardShouldPersistTaps="handled">
      <Text style={styles.h1}>Sign in to Live Fixture</Text>
      <Text>Username</Text>
      <TextInput
        testID="sign-in-username"
        style={styles.input}
        value={user}
        onChangeText={setUser}
        placeholder="Username"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
      />
      <Text>Password</Text>
      <TextInput
        testID="sign-in-password"
        style={styles.input}
        value={phrase}
        onChangeText={setPhrase}
        placeholder="Password"
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
      />
      {error ? <Text style={styles.row}>{error}</Text> : null}
      <Pressable
        testID="sign-in-submit"
        accessibilityRole="button"
        style={styles.button}
        onPress={() => {
          if (user === TEST_ACCOUNT[0] && phrase === TEST_ACCOUNT[1]) onSignIn();
          else setError("Wrong username or password");
        }}
      >
        <Text style={styles.buttonText}>Sign in</Text>
      </Pressable>
    </ScrollView>
  );
}

// A forced-update prompt drawn over the whole app in the same window, as many apps do.
function UpdateGate({ onLater }: { onLater: () => void }) {
  return (
    <View style={styles.gate}>
      <Text style={styles.h1}>Update required</Text>
      <Text style={styles.row}>A new version of Live Fixture is available.</Text>
      <Pressable style={styles.button}>
        <Text style={styles.buttonText}>Update now</Text>
      </Pressable>
      <Pressable onPress={onLater}>
        <Text style={styles.link}>Later</Text>
      </Pressable>
    </View>
  );
}

export default function App() {
  const [screen, setScreen] = useState<Screen>("home");
  const [splash, setSplash] = useState(SPLASH_MS > 0);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    if (!splash) return;
    const timer = setTimeout(() => setSplash(false), SPLASH_MS);
    return () => clearTimeout(timer);
  }, [splash]);
  useEffect(() => {
    const open = (url: string | null) => {
      const s = screenOf(url);
      if (s) setScreen(s);
      if (sessionOf(url)) setSignedIn(true);
    };
    Linking.getInitialURL().then(open);
    const sub = Linking.addEventListener("url", ({ url }) => open(url));
    return () => sub.remove();
  }, []);
  if (splash) return <View style={styles.splash} />;
  return (
    <SafeAreaView style={styles.fill}>
      <StatusBar style="auto" />
      <View style={styles.fill}>
        {(screen === "home" || screen === "gate") && <Home />}
        {screen === "form" && <Form />}
        {screen === "modal" && <ModalScreen transparent={false} />}
        {screen === "overlay" && <ModalScreen transparent />}
        {screen === "media" && <Media />}
        {screen === "actions" && <Actions />}
        {screen === "build" && <Build />}
        {screen === "logged-error" && <LoggedError />}
        {screen === "render-error" && <RenderError />}
        {screen === "account" && <Account signedIn={signedIn} onSignIn={() => setSignedIn(true)} />}
      </View>
      <View style={styles.tabs}>
        {SCREENS.map((s) => (
          <Pressable key={s} onPress={() => setScreen(s)} style={styles.tab} accessibilityRole="tab">
            <Text style={[styles.tabText, s === screen && styles.tabActive]}>{s}</Text>
          </Pressable>
        ))}
      </View>
      {screen === "gate" && <UpdateGate onLater={() => setScreen("home")} />}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: "#fff" },
  pad: { padding: 16, gap: 12 },
  h1: { fontSize: 24, fontWeight: "700", padding: 16 },
  row: { fontSize: 16, paddingHorizontal: 16, paddingVertical: 10 },
  input: { borderWidth: 1, borderColor: "#999", padding: 8, borderRadius: 6 },
  inline: { flexDirection: "row", alignItems: "center", gap: 12 },
  button: { backgroundColor: "#7a1f3d", padding: 12, borderRadius: 8, marginHorizontal: 16 },
  buttonText: { color: "#fff", textAlign: "center" },
  link: { color: "#7a1f3d", padding: 16, fontSize: 16 },
  scrim: { flex: 1, backgroundColor: "rgba(0,0,0,0.3)", justifyContent: "center", alignItems: "center" },
  card: { backgroundColor: "#fff", padding: 16, borderRadius: 8 },
  tabs: { flexDirection: "row", borderTopWidth: 1, borderColor: "#ddd" },
  tab: { flex: 1, paddingVertical: 12 },
  tabText: { textAlign: "center", fontSize: 12 },
  tabActive: { fontWeight: "700" },
  splash: { flex: 1, backgroundColor: "#7a1f3d" },
  gate: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "#fff",
    justifyContent: "center",
    gap: 12,
  },
});
