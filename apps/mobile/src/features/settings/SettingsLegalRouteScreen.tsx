import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SettingsLegalDocumentRouteScreen } from "./components/SettingsLegalDocumentRouteScreen";
import { LEGAL_URL } from "./lib/legal-document-url";

export function SettingsLegalRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const documentName = gt({ context: "legal documents page title" })`Legal`;
  if (!LEGAL_URL) {
    return (
      <View className="flex-1 bg-sheet">
        <SheetHeader title={documentName} onClose={() => navigation.goBack()} />
        <View className="flex-1 items-center justify-center px-8">
          <Text className="text-center text-sm leading-normal text-foreground-muted">
            {gt`This build has no legal documents configured.`}
          </Text>
        </View>
      </View>
    );
  }
  return <SettingsLegalDocumentRouteScreen documentName={documentName} documentUrl={LEGAL_URL} />;
}
