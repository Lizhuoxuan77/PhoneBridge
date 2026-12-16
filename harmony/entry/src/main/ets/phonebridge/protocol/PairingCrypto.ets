import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { ProtocolError } from './ProtocolError';
import { encodeUtf8 } from './Utf8';
import { base64Decode, base64Encode, base64UrlEncodeNoPad, hkdfSha256 } from './PairingKdf';

/**
 * HarmonyOS 配对密码学（协议 v0.2 §6.7，与电脑端/Android 端互通）：
 * P-256 ECDH（cryptoFramework 'ECC256'）→ HKDF-SHA256 → 6 位 SAS + AES-256-GCM 密封设备令牌。
 */
export class PairingKeyMaterial {
  readonly privateKey: cryptoFramework.PriKey;
  readonly publicKeyBase64: string;

  constructor(privateKey: cryptoFramework.PriKey, publicKeyBase64: string) {
    this.privateKey = privateKey;
    this.publicKeyBase64 = publicKeyBase64;
  }
}

export function generateKeyMaterial(): PairingKeyMaterial {
  const gen = cryptoFramework.createAsyKeyGenerator('ECC256');
  const kp = gen.generateKeyPairSync();
  const pubDer = new Uint8Array(kp.pubKey.getEncoded().data);
  return new PairingKeyMaterial(kp.priKey, base64Encode(pubDer));
}

export function importPeerPublicKey(publicKeyBase64: string): cryptoFramework.PubKey {
  let bytes: Uint8Array;
  try {
    bytes = base64Decode(publicKeyBase64);
  } catch (e) {
    throw new ProtocolError(400, 'bad_request', 'invalid pubKey');
  }
  try {
    const gen = cryptoFramework.createAsyKeyGenerator('ECC256');
    const kp = gen.convertKeySync({ data: bytes }, null);
    return kp.pubKey;
  } catch (e) {
    throw new ProtocolError(400, 'bad_request', 'invalid pubKey');
  }
}

export function sharedSecret(privateKey: cryptoFramework.PriKey, peerPublicKey: cryptoFramework.PubKey): Uint8Array {
  try {
    const ka = cryptoFramework.createKeyAgreement('ECC256');
    return new Uint8Array(ka.generateSecretSync(privateKey, peerPublicKey).data);
  } catch (e) {
    throw new ProtocolError(400, 'bad_request', 'pubKey is not a P-256 EC key');
  }
}

export function randomBytes(length: number): Uint8Array {
  const rnd = cryptoFramework.createRandom();
  return new Uint8Array(rnd.generateRandomSync(length).data);
}

export function newDeviceToken(): string {
  return base64UrlEncodeNoPad(randomBytes(32));
}

/** AES-256-GCM 密封：返回 base64(nonce[12] || ciphertext || tag[16])。 */
export function sealToken(token: string, shared: Uint8Array, pairId: string): string {
  const key = hkdfSha256(shared, encodeUtf8(pairId), encodeUtf8('phonebridge-token'), 32);
  const nonce = randomBytes(12);
  const symGen = cryptoFramework.createSymKeyGenerator('AES256');
  const symKey = symGen.convertKeySync({ data: key });
  const cipher = cryptoFramework.createCipher('AES256|GCM|NoPadding');
  const params: cryptoFramework.GcmParamsSpec = {
    algName: 'GcmParamsSpec',
    iv: { data: nonce },
    aad: { data: encodeUtf8(pairId) },
    authTag: { data: new Uint8Array(16) }
  };
  cipher.initSync(cryptoFramework.CryptoMode.ENCRYPT_MODE, symKey, params);
  const out = new Uint8Array(cipher.doFinalSync({ data: encodeUtf8(token) }).data);
  const sealed = new Uint8Array(nonce.length + out.length);
  sealed.set(nonce, 0);
  sealed.set(out, nonce.length);
  return base64Encode(sealed);
}
