package in.kaamsetu.controller;

import in.kaamsetu.service.DocumentStorageService;
import in.kaamsetu.service.GeminiService;
import in.kaamsetu.service.SchemeCatalogService;
import in.kaamsetu.service.SessionPersistenceService;
import in.kaamsetu.service.VoiceSessionTokenService;
import jakarta.servlet.http.HttpSession;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api")
public class KaamSetuApiController {

  private static final Set<String> ALLOWED_MIME =
      Set.of("image/jpeg", "image/png", "image/webp", "application/pdf");

  private final GeminiService geminiService;
  private final SchemeCatalogService schemeCatalogService;
  private final VoiceSessionTokenService voiceTokenService;
  private final SessionPersistenceService sessionPersistenceService;
  private final DocumentStorageService documentStorageService;

  public KaamSetuApiController(
      GeminiService geminiService,
      SchemeCatalogService schemeCatalogService,
      VoiceSessionTokenService voiceTokenService,
      SessionPersistenceService sessionPersistenceService,
      DocumentStorageService documentStorageService) {
    this.geminiService = geminiService;
    this.schemeCatalogService = schemeCatalogService;
    this.voiceTokenService = voiceTokenService;
    this.sessionPersistenceService = sessionPersistenceService;
    this.documentStorageService = documentStorageService;
  }

  @GetMapping("/health")
  public Map<String, Object> health() {
    Map<String, Object> status = new LinkedHashMap<>();
    status.put("ok", true);
    status.put("backend", "spring-boot-java-21");
    status.put("geminiConfigured", geminiService.isConfigured());
    status.put("genAiJavaSdkReady", geminiService.isJavaSdkReady());
    status.put("schemeCount", schemeCatalogService.count());
    status.put("schemeCatalogStorage", schemeCatalogService.storageMode());
    status.put("persistence", sessionPersistenceService.storageMode());
    status.put("documentStorage", documentStorageService.isGcsActive() ? "gcs-transient" : "transient-memory");
    return status;
  }

  // ---- Backend-Driven & Firestore-Synced Scheme Catalog ----

  @GetMapping("/schemes")
  public Map<String, Object> listSchemes(
      @RequestParam(required = false) String level,
      @RequestParam(required = false) String state,
      @RequestParam(required = false) String sector,
      @RequestParam(required = false) String q) {
    List<Map<String, Object>> filtered =
        schemeCatalogService.listSchemes(level, state, sector, q);
    return Map.of("schemes", filtered, "total", filtered.size(), "count", filtered.size());
  }

  @GetMapping("/schemes/{id}")
  public Map<String, Object> getScheme(@PathVariable String id) {
    return schemeCatalogService
        .findById(id)
        .map(scheme -> Map.<String, Object>of("scheme", scheme))
        .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Scheme not found."));
  }

  public record DiscoverSchemeRequest(String query, String stateName) {}

  @SuppressWarnings("unchecked")
  @PostMapping("/schemes/discover")
  public Map<String, Object> discoverScheme(
      @RequestHeader(value = "X-KaamSetu-Uid", required = false) String userId,
      @RequestBody DiscoverSchemeRequest body) {
    if (body == null || body.query() == null || body.query().trim().length() < 3) {
      throw new ResponseStatusException(
          HttpStatus.BAD_REQUEST, "Enter a Central or State scheme name to discover and sync.");
    }
    Map<String, Object> discovered = geminiService.discoverScheme(body.query(), body.stateName());
    Map<String, Object> scheme = (Map<String, Object>) discovered.get("scheme");
    if (scheme != null) {
      schemeCatalogService.upsertScheme(scheme, userId);
    }
    return discovered;
  }

  @PostMapping("/schemes/sync")
  public Map<String, Object> syncSchemes(
      @RequestHeader(value = "X-KaamSetu-Uid", required = false) String userId) {
    int synced = schemeCatalogService.syncSeedCatalogToFirestore(userId);
    schemeCatalogService.refreshFromFirestore();
    return Map.of(
        "syncedCount", synced,
        "totalSchemes", schemeCatalogService.count(),
        "storage", schemeCatalogService.storageMode());
  }

  // ---- Real-Time Voice Ephemeral Token Minting (Spring Session + HMAC) ----

  public record VoiceTokenRequest(String languageName, String schemeName, String schemePortal) {}

  @PostMapping("/voice/session-token")
  public Map<String, Object> mintVoiceToken(
      HttpSession session,
      @RequestBody(required = false) VoiceTokenRequest body) {
    if (!geminiService.isConfigured()) {
      throw new ResponseStatusException(
          HttpStatus.SERVICE_UNAVAILABLE,
          "GEMINI_API_KEY is not configured on the Spring Boot server.");
    }
    VoiceSessionTokenService.MintResult minted = voiceTokenService.mintToken(
        session,
        body != null ? body.languageName() : "English",
        body != null ? body.schemeName() : "General Central & State Schemes",
        body != null ? body.schemePortal() : "india.gov.in");
    return Map.of(
        "token", minted.token(),
        "sessionId", minted.sessionId(),
        "expiresAt", minted.expiresAt(),
        "liveModel", minted.liveModel(),
        "wsPath", minted.wsPath());
  }

  // ---- Firestore + Session-Only Memory Fallback Persistence ----

  @GetMapping("/sessions/{schemeId}")
  public Map<String, Object> getSession(
      HttpSession httpSession,
      @PathVariable String schemeId,
      @RequestHeader(value = "X-KaamSetu-Uid", required = false) String userId) {
    String ownerId = resolveOwnerId(userId, httpSession);
    return sessionPersistenceService
        .loadSession(ownerId, schemeId)
        .map(s -> Map.<String, Object>of(
            "found", true,
            "storage", sessionPersistenceService.storageMode(),
            "session", s))
        .orElseGet(() -> Map.of(
            "found", false,
            "storage", sessionPersistenceService.storageMode()));
  }

  @PutMapping("/sessions/{schemeId}")
  public Map<String, Object> saveSession(
      HttpSession httpSession,
      @PathVariable String schemeId,
      @RequestHeader(value = "X-KaamSetu-Uid", required = false) String userId,
      @RequestBody Map<String, Object> payload) {
    String ownerId = resolveOwnerId(userId, httpSession);
    return sessionPersistenceService.saveSession(ownerId, schemeId, payload);
  }

  @DeleteMapping("/sessions/{schemeId}")
  public Map<String, Object> deleteSession(
      HttpSession httpSession,
      @PathVariable String schemeId,
      @RequestHeader(value = "X-KaamSetu-Uid", required = false) String userId) {
    String ownerId = resolveOwnerId(userId, httpSession);
    sessionPersistenceService.deleteSession(ownerId, schemeId);
    return Map.of("deleted", true);
  }

  private static String resolveOwnerId(String userId, HttpSession session) {
    if (userId != null && !userId.isBlank()) {
      return userId.trim();
    }
    return "anon-" + session.getId();
  }

  // ---- Gemini AI Endpoints ----

  public record VoiceAskRequest(
      String question,
      String languageName,
      String schemeName,
      String schemePortal,
      String checklistSummary) {}

  @PostMapping("/voice-ask")
  public Map<String, Object> voiceAsk(@RequestBody VoiceAskRequest body) {
    if (body == null || body.question() == null || body.question().isBlank()) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Please provide a question.");
    }
    return geminiService.voiceAsk(
        body.question(),
        body.languageName(),
        body.schemeName(),
        body.schemePortal(),
        body.checklistSummary());
  }

  public record ChatRequest(
      String message,
      List<Map<String, String>> history,
      String languageName,
      String schemeName,
      String schemePortal,
      String checklistSummary) {}

  @PostMapping("/chat")
  public Map<String, Object> chat(@RequestBody ChatRequest body) {
    if (body == null || body.message() == null || body.message().isBlank()) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Message cannot be empty.");
    }
    return geminiService.chat(
        body.message(),
        body.history(),
        body.languageName(),
        body.schemeName(),
        body.schemePortal(),
        body.checklistSummary());
  }

  public record ExtractDocumentRequest(
      String base64Data,
      String mimeType,
      String fileName,
      String schemeName,
      String languageName) {}

  @PostMapping("/extract-document")
  public Map<String, Object> extractDocument(@RequestBody ExtractDocumentRequest body) {
    if (body == null || body.base64Data() == null || body.base64Data().isBlank()
        || body.mimeType() == null || body.mimeType().isBlank()) {
      throw new ResponseStatusException(
          HttpStatus.BAD_REQUEST, "Uploaded file data and MIME type are required.");
    }
    if (!ALLOWED_MIME.contains(body.mimeType())) {
      throw new ResponseStatusException(
          HttpStatus.BAD_REQUEST, "Please upload a PDF, JPG, PNG, or WEBP document.");
    }
    DocumentStorageService.TransientHandle staged = documentStorageService.stageTransientDocument(
        body.base64Data(), body.mimeType(), body.fileName());
    try {
      return geminiService.extractDocument(
          body.base64Data(),
          body.mimeType(),
          body.fileName(),
          body.schemeName(),
          body.languageName());
    } finally {
      documentStorageService.purgeTransientDocument(staged);
    }
  }

  public record VerifyOfficialRequest(String schemeName, String portalUrl, String languageName) {}

  @PostMapping("/verify-official")
  public Map<String, Object> verifyOfficial(@RequestBody VerifyOfficialRequest body) {
    if (body == null || body.schemeName() == null || body.schemeName().isBlank()) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Scheme name is required.");
    }
    return geminiService.verifyOfficial(body.schemeName(), body.portalUrl(), body.languageName());
  }

  public record TtsRequest(String text, String language) {}

  @PostMapping("/tts")
  public Map<String, Object> tts(@RequestBody TtsRequest body) {
    if (body == null || body.text() == null || body.text().isBlank()) {
      throw new ResponseStatusException(
          HttpStatus.BAD_REQUEST, "Text is required for speech generation.");
    }
    return geminiService.synthesizeSpeech(body.text(), body.language());
  }

  public record TranscribeRequest(String audioBase64, String mimeType, String languageName) {}

  @PostMapping("/transcribe")
  public Map<String, Object> transcribe(@RequestBody TranscribeRequest body) {
    if (body == null || body.audioBase64() == null || body.audioBase64().isBlank()) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Recorded audio data is required.");
    }
    return geminiService.transcribeAudio(body.audioBase64(), body.mimeType(), body.languageName());
  }
}
