import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";

const archivePrefix = (key: string) => key + ".unreadable.";

/** Commit an idempotent byte-for-byte local backup before replacing an unreadable value. */
export async function preserveUnreadableValue(key: string, raw: string) {
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, raw);
  await AsyncStorage.setItem(archivePrefix(key) + digest, raw);
}

/** Explicit campaign reset deletes archived records as well as the active save. */
export async function removeUnreadableArchives(key: string) {
  const archives = (await AsyncStorage.getAllKeys()).filter((entry) => entry.startsWith(archivePrefix(key)));
  if (archives.length) await AsyncStorage.multiRemove(archives);
}
