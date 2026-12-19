package in.kaamsetu.service;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.google.genai.Client;
import in.kaamsetu.util.PrivacyGuard;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;

/**
 * Integrates the official Google Gen AI Java SDK (com.google.genai.Client)
 * alongside Gemini Interactions API endpoints for text, multimodal OCR,
 * Google Search grounding, TTS speech synthesis, and audio transcription.
 */
@Service
public class GeminiService {

  private static final Logger log = LoggerFactory.getLogger(GeminiService.class);

  private static final String SYSTEM_BASE = """
      You are KaamSetu, an independent AI preparation assistant helping citizens in India prepare paperwork for Central and State Government welfare schemes.
      Rules you MUST follow strictly:
      1. Clearly stay an independent preparation aid — NOT a government website. Never guarantee approval or official eligibility.
      2. NEVER ask for Aadhaar numbers, bank account numbers, PAN numbers, IFSC codes, passwords, or OTPs.
      3. Keep answers plain, warm, practical, and easy to read aloud (3-5 short sentences max when answering voice questions).
      4. Always reference official .gov.in portals when mentioning where to submit.
      5. Respond in the requested Indian language naturally in its native script.
      """;

  private final Client genAiClient;
  private final RestClient restClient;
  private final ObjectMapper objectMapper;
  private final String apiKey;
  private final String textModel;
  private final String ttsModel;
  private final String transcribeModel;
  private final String liveModel;

  public GeminiService(
      ObjectMapper objectMapper,
      @Value("${kaamsetu.gemini.api-key:}") String apiKey,
      @Value("${kaamsetu.gemini.base-url}") String baseUrl,
      @Value("${kaamsetu.gemini.text-model}") String textModel,
      @Value("${kaamsetu.gemini.tts-model}") String ttsModel,
      @Value("${kaamsetu.gemini.transcribe-model:gemini-3.5-transcribe}") String transcribeModel,
      @Value("${kaamsetu.gemini.live-model:gemini-4-live}") String liveModel) {
    this.objectMapper = objectMapper;
    this.apiKey = apiKey == null ? "" : apiKey.trim();
    this.textModel = textModel;
    this.ttsModel = ttsModel;
    this.transcribeModel = transcribeModel;
    this.liveModel = liveModel;

    Client sdkClient = null;
    if (isConfigured()) {
      try {
        sdkClient = Client.builder().apiKey(this.apiKey).build();
        log.info("Google Gen AI Java SDK client initialized.");
      } catch (Exception ex) {
        log.warn("Google Gen AI Java SDK initialization note: {}", ex.getMessage());
      }
    }
    this.genAiClient = sdkClient;

    this.restClient = RestClient.builder()
        .baseUrl(baseUrl)
        .defaultHeader("User-Agent", "kaamsetu-spring-boot")
        .build();
  }

  public boolean isConfigured() {
    return !apiKey.isEmpty() && !apiKey.equals("MY_GEMINI_API_KEY");
  }

  public boolean isJavaSdkReady() {
    return genAiClient != null;
  }

  public String getLiveModel() {
    return liveModel;
  }

  private JsonNode callInteractions(Map<String, Object> payload) {
    if (!isConfigured()) {
      throw new ResponseStatusException(
          HttpStatus.SERVICE_UNAVAILABLE,
          "GEMINI_API_KEY is not configured on the Spring Boot server.");
    }
    try {
      String raw = restClient.post()
          .uri("/v1beta/interactions")
          .header("x-goog-api-key", apiKey)
          .contentType(MediaType.APPLICATION_JSON)
          .body(payload)
          .retrieve()
          .body(String.class);
      return objectMapper.readTree(raw);
    } catch (Exception ex) {
      throw new ResponseStatusException(
          HttpStatus.BAD_GATEWAY,
          "Gemini API request failed: " + ex.getMessage(),
          ex);
    }
  }

  private String extractOutputText(JsonNode interaction) {
    if (interaction.hasNonNull("output_text")) {
      return interaction.get("output_text").asText();
    }
    StringBuilder sb = new StringBuilder();
    JsonNode outputs = interaction.path("outputs");
    if (outputs.isArray()) {
      for (JsonNode block : outputs) {
        if ("text".equals(block.path("type").asText()) && block.hasNonNull("text")) {
          sb.append(block.get("text").asText());
        }
      }
    }
    if (sb.isEmpty()) {
      JsonNode steps = interaction.path("steps");
      if (steps.isArray()) {
        for (JsonNode step : steps) {
          if ("model_output".equals(step.path("type").asText())) {
            for (JsonNode block : step.path("content")) {
              if ("text".equals(block.path("type").asText()) && block.hasNonNull("text")) {
                sb.append(block.get("text").asText());
              }
            }
          }
        }
      }
    }
    return sb.toString().trim();
  }

  public Map<String, Object> voiceAsk(
      String question,
      String languageName,
      String schemeName,
      String schemePortal,
      String checklistSummary) {
    String warning = PrivacyGuard.detectWarning(question);
    String safeQuestion = PrivacyGuard.redactPii(question);
    String safeChecklist = PrivacyGuard.redactPii(checklistSummary);

    String prompt = String.join(
        "\n",
        "Active scheme: " + defaultIfBlank(schemeName, "General Central & State Schemes")
            + " (" + defaultIfBlank(schemePortal, "india.gov.in") + ")",
        "Preferred reply language: " + defaultIfBlank(languageName, "English"),
        safeChecklist.isEmpty() ? "" : "Current checklist status: " + safeChecklist,
        "Citizen question: " + safeQuestion);

    Map<String, Object> schema = Map.of(
        "type", "object",
        "properties", Map.of(
            "answer", Map.of("type", "string"),
            "followUps", Map.of("type", "array", "items", Map.of("type", "string"))),
        "required", List.of("answer", "followUps"));

    Map<String, Object> payload = new HashMap<>();
    payload.put("model", textModel);
    payload.put("input", prompt);
    payload.put("system_instruction",
        SYSTEM_BASE + "\nReturn a concise spoken-friendly answer and 2 short follow-up questions in the requested language.");
    payload.put("generation_config", Map.of("thinking_level", "low"));
    payload.put("response_format", Map.of(
        "type", "text",
        "mime_type", "application/json",
        "schema", schema));
    payload.put("store", false);

    JsonNode interaction = callInteractions(payload);
    String jsonText = extractOutputText(interaction);
    try {
      Map<String, Object> parsed =
          objectMapper.readValue(jsonText, new TypeReference<Map<String, Object>>() {});
      Map<String, Object> res = new HashMap<>();
      res.put("answer", parsed.getOrDefault("answer", "Please verify details on the official portal."));
      res.put("followUps", parsed.getOrDefault("followUps", List.of()));
      res.put("privacyWarning", warning);
      return res;
    } catch (Exception ex) {
      Map<String, Object> res = new HashMap<>();
      res.put("answer", jsonText.isEmpty() ? "Please check the official government portal." : jsonText);
      res.put("followUps", List.of());
      res.put("privacyWarning", warning);
      return res;
    }
  }

  public Map<String, Object> chat(
      String message,
      List<Map<String, String>> history,
      String languageName,
      String schemeName,
      String schemePortal,
      String checklistSummary) {
    String warning = PrivacyGuard.detectWarning(message);
    String safeMsg = PrivacyGuard.redactPii(message);

    StringBuilder historyBlock = new StringBuilder();
    if (history != null) {
      int start = Math.max(0, history.size() - 6);
      for (int i = start; i < history.size(); i++) {
        Map<String, String> item = history.get(i);
        String speaker = "user".equals(item.get("role")) ? "Citizen" : "KaamSetu";
        historyBlock.append(speaker)
            .append(": ")
            .append(PrivacyGuard.redactPii(item.getOrDefault("text", "")))
            .append("\n");
      }
    }

    String prompt = String.join(
        "\n\n",
        "Active scheme: " + defaultIfBlank(schemeName, "General Schemes")
            + " (" + defaultIfBlank(schemePortal, "india.gov.in") + ")",
        "Preferred reply language: " + defaultIfBlank(languageName, "English"),
        checklistSummary == null || checklistSummary.isBlank()
            ? ""
            : "Checklist status: " + PrivacyGuard.redactPii(checklistSummary),
        historyBlock.isEmpty() ? "" : "Recent conversation:\n" + historyBlock,
        "Citizen: " + safeMsg);

    Map<String, Object> payload = new HashMap<>();
    payload.put("model", textModel);
    payload.put("input", prompt);
    payload.put("system_instruction",
        SYSTEM_BASE + "\nHelp the citizen prepare paperwork step by step in clear plain prose.");
    payload.put("generation_config", Map.of("thinking_level", "low"));
    payload.put("store", false);

    JsonNode interaction = callInteractions(payload);
    Map<String, Object> res = new HashMap<>();
    res.put("answer", extractOutputText(interaction));
    res.put("privacyWarning", warning);
    return res;
  }

  public Map<String, Object> extractDocument(
      String base64Data,
      String mimeType,
      String fileName,
      String schemeName,
      String languageName) {
    String contentType = "application/pdf".equals(mimeType) ? "document" : "image";
    String prompt = String.join(
        "\n",
        "Inspect this uploaded document (" + defaultIfBlank(fileName, "paper")
            + ") to help a citizen prepare paperwork for: " + defaultIfBlank(schemeName, "Indian government scheme") + ".",
        "Preferred label/note language: " + defaultIfBlank(languageName, "English") + ".",
        "Extract ONLY non-sensitive preparation fields (name, land area, district/state, income, card/certificate type, issue/validity date).",
        "CRITICAL PRIVACY RULE: NEVER output Aadhaar numbers, PAN numbers, bank account numbers, phone numbers, or passwords.");

    Map<String, Object> fieldSchema = Map.of(
        "type", "object",
        "properties", Map.of(
            "id", Map.of("type", "string"),
            "label", Map.of("type", "string"),
            "value", Map.of("type", "string"),
            "confidence", Map.of("type", "number"),
            "pageRef", Map.of("type", "string"),
            "needsCheck", Map.of("type", "boolean"),
            "helperNote", Map.of("type", "string")),
        "required", List.of("id", "label", "value", "confidence", "pageRef", "needsCheck"));

    Map<String, Object> schema = Map.of(
        "type", "object",
        "properties", Map.of(
            "excerptTitle", Map.of("type", "string"),
            "excerptLines", Map.of("type", "array", "items", Map.of("type", "string")),
            "fields", Map.of("type", "array", "items", fieldSchema)),
        "required", List.of("excerptTitle", "excerptLines", "fields"));

    Map<String, Object> payload = new HashMap<>();
    payload.put("model", textModel);
    payload.put("input", List.of(
        Map.of("type", contentType, "mime_type", mimeType, "data", base64Data),
        Map.of("type", "text", "text", prompt)));
    payload.put("system_instruction", SYSTEM_BASE);
    payload.put("generation_config", Map.of("thinking_level", "low"));
    payload.put("response_format", Map.of(
        "type", "text",
        "mime_type", "application/json",
        "schema", schema));
    payload.put("store", false);

    JsonNode interaction = callInteractions(payload);
    String jsonText = extractOutputText(interaction);
    try {
      return objectMapper.readValue(jsonText, new TypeReference<Map<String, Object>>() {});
    } catch (Exception ex) {
      throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Failed to parse extracted fields.", ex);
    }
  }

  public Map<String, Object> verifyOfficial(
      String schemeName,
      String portalUrl,
      String languageName) {
    String prompt = String.join(
        "\n",
        "Check the latest official required documents and key eligibility reminders for the Indian government scheme: \""
            + schemeName + "\" (official portal: " + defaultIfBlank(portalUrl, "gov.in") + ").",
        "Reply language: " + defaultIfBlank(languageName, "English") + ".",
        "Summarize in 3 short plain sentences focused strictly on paperwork preparation and recent official updates. Prefer .gov.in sources.");

    Map<String, Object> payload = new HashMap<>();
    payload.put("model", textModel);
    payload.put("input", prompt);
    payload.put("system_instruction", SYSTEM_BASE);
    payload.put("tools", List.of(Map.of("type", "google_search")));
    payload.put("store", false);

    JsonNode interaction = callInteractions(payload);
    List<Map<String, String>> sources = new ArrayList<>();
    Set<String> seen = new HashSet<>();
    for (JsonNode step : interaction.path("steps")) {
      if ("model_output".equals(step.path("type").asText())) {
        for (JsonNode block : step.path("content")) {
          if ("text".equals(block.path("type").asText())) {
            for (JsonNode ann : block.path("annotations")) {
              String url = ann.path("url").asText("");
              if ("url_citation".equals(ann.path("type").asText()) && !url.isEmpty() && seen.add(url)) {
                Map<String, String> src = new HashMap<>();
                src.put("url", url);
                if (ann.hasNonNull("title")) {
                  src.put("title", ann.get("title").asText());
                }
                sources.add(src);
              }
            }
          }
        }
      }
    }

    Map<String, Object> res = new HashMap<>();
    res.put("summary", extractOutputText(interaction));
    res.put("sources", sources.size() > 5 ? sources.subList(0, 5) : sources);
    return res;
  }

  public Map<String, Object> synthesizeSpeech(String text, String language) {
    String safeText = PrivacyGuard.redactPii(text);
    if (safeText.length() > 1200) {
      safeText = safeText.substring(0, 1200);
    }
    String langCode = defaultIfBlank(language, "en-IN");

    Map<String, Object> payload = new HashMap<>();
    payload.put("model", ttsModel);
    payload.put("input", List.of(Map.of(
        "type", "text",
        "text", safeText,
        "annotations", List.of(Map.of(
            "type", "speech_metadata",
            "style", "Warm, calm, clear civic helpdesk guide speaking slowly for easy understanding")))));
    payload.put("response_format", Map.of("type", "audio"));
    payload.put("generation_config", Map.of(
        "speech_config", List.of(Map.of("language", langCode, "voice", "Kore"))));
    payload.put("store", false);

    JsonNode interaction = callInteractions(payload);
    JsonNode outputAudio = interaction.path("output_audio");
    String base64 = outputAudio.path("data").asText("");
    String mimeType = outputAudio.path("mime_type").asText("audio/wav");

    if (base64.isEmpty()) {
      for (JsonNode step : interaction.path("steps")) {
        if ("model_output".equals(step.path("type").asText())) {
          for (JsonNode block : step.path("content")) {
            if ("audio".equals(block.path("type").asText()) && block.hasNonNull("data")) {
              base64 = block.get("data").asText();
              mimeType = block.path("mime_type").asText("audio/wav");
            }
          }
        }
      }
    }

    if (base64.isEmpty()) {
      throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "No audio returned by TTS model.");
    }

    return Map.of("audioBase64", base64, "mimeType", mimeType);
  }

  public Map<String, Object> transcribeAudio(
      String audioBase64,
      String mimeType,
      String languageName) {
    String cleanMime = defaultIfBlank(mimeType, "audio/webm").split(";")[0].trim().toLowerCase();
    if ("audio/m4a".equals(cleanMime)) {
      cleanMime = "audio/mp4";
    }
    String prompt = "Transcribe this spoken citizen question accurately"
        + (languageName == null || languageName.isBlank() ? "" : " (expected language: " + languageName.trim() + ")")
        + ". Return only the spoken words as plain text with no extra commentary.";

    Map<String, Object> payload = new HashMap<>();
    payload.put("model", transcribeModel);
    payload.put("input", List.of(
        Map.of("type", "audio", "data", audioBase64, "mime_type", cleanMime),
        Map.of("type", "text", "text", prompt)));
    payload.put("store", false);

    JsonNode interaction = callInteractions(payload);
    String rawText = extractOutputText(interaction);
    if (rawText.isEmpty()) {
      throw new ResponseStatusException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          "Could not detect speech in the recording. Please speak clearly and try again.");
    }

    String warning = PrivacyGuard.detectWarning(rawText);
    String safeTranscript = PrivacyGuard.redactPii(rawText);
    Map<String, Object> res = new HashMap<>();
    res.put("transcript", safeTranscript);
    res.put("privacyWarning", warning);
    return res;
  }

  public Map<String, Object> discoverScheme(String query, String stateName) {
    String safeQuery = PrivacyGuard.redactPii(query);
    String safeState = PrivacyGuard.redactPii(stateName);
    String searchPrompt = String.join(
        "\n",
        "Research the official Indian government welfare scheme: \"" + safeQuery + "\""
            + (safeState.isEmpty() ? "" : " (State/UT focus: " + safeState + ")") + ".",
        "Return factual details strictly from official .gov.in or .nic.in sources: full name, Central or State level, state name, benefit summary, official portal URL, 3 key eligibility questions, and 3-4 required preparation documents.",
        "Never ask for Aadhaar, bank account numbers, or personal PII.");

    Map<String, Object> searchPayload = new HashMap<>();
    searchPayload.put("model", textModel);
    searchPayload.put("input", searchPrompt);
    searchPayload.put("system_instruction", SYSTEM_BASE);
    searchPayload.put("tools", List.of(Map.of("type", "google_search")));
    searchPayload.put("store", false);

    JsonNode grounded = callInteractions(searchPayload);
    List<Map<String, String>> sources = new ArrayList<>();
    Set<String> seen = new HashSet<>();
    for (JsonNode step : grounded.path("steps")) {
      if ("model_output".equals(step.path("type").asText())) {
        for (JsonNode block : step.path("content")) {
          if ("text".equals(block.path("type").asText())) {
            for (JsonNode ann : block.path("annotations")) {
              String url = ann.path("url").asText("");
              if ("url_citation".equals(ann.path("type").asText()) && !url.isEmpty() && seen.add(url)) {
                Map<String, String> src = new HashMap<>();
                src.put("url", url);
                if (ann.hasNonNull("title")) {
                  src.put("title", ann.get("title").asText());
                }
                sources.add(src);
              }
            }
          }
        }
      }
    }

    String researchText = extractOutputText(grounded);
    String structurePrompt = String.join(
        "\n\n",
        "Convert this grounded research about \"" + safeQuery + "\" into a valid JSON object matching KaamSetu's SchemeDefinition schema.",
        "Include keys: id (lowercase_slug), name, shortName, level (central|state), stateCode (all or 2-letter code), stateLabel, sector (Agriculture|Health|Welfare|Housing|Education|Employment), summary, portalUrl, portalLabel, verifiedDate, rulesStatus (ready), benefitLine, documentHint, questions (3 items with id, shortLabel, title, subtitle, why, linkedChecklistId, options[]), checklist (3-4 items with id, title, description, defaultStatus, nextStepHint).",
        "Grounded research:\n" + researchText);

    Map<String, Object> structPayload = new HashMap<>();
    structPayload.put("model", textModel);
    structPayload.put("input", structurePrompt);
    structPayload.put("system_instruction", SYSTEM_BASE + "\nReturn strictly valid JSON only.");
    structPayload.put("generation_config", Map.of("thinking_level", "low"));
    structPayload.put("response_format", Map.of("type", "text", "mime_type", "application/json"));
    structPayload.put("store", false);

    JsonNode structured = callInteractions(structPayload);
    String jsonText = extractOutputText(structured);
    try {
      Map<String, Object> scheme =
          objectMapper.readValue(jsonText, new TypeReference<Map<String, Object>>() {});
      String rawId = String.valueOf(scheme.getOrDefault("id", safeQuery))
          .toLowerCase()
          .replaceAll("[^a-z0-9]+", "_")
          .replaceAll("^_+|_+$", "");
      if (rawId.length() > 56) {
        rawId = rawId.substring(0, 56);
      }
      if (rawId.isEmpty()) {
        rawId = "scheme_" + System.currentTimeMillis();
      }
      scheme.put("id", rawId);
      scheme.putIfAbsent("rulesStatus", "ready");
      scheme.putIfAbsent("verifiedDate", "Synced");
      scheme.putIfAbsent("sampleDoc", Map.of(
          "fileName", rawId + "_sample.pdf",
          "fileSize", "420 KB",
          "pages", "1 page",
          "excerptTitle", scheme.getOrDefault("shortName", safeQuery) + " — Sample Paper",
          "excerptLines", List.of("Official portal: " + scheme.getOrDefault("portalLabel", "myscheme.gov.in")),
          "fields", List.of()));

      Map<String, Object> result = new HashMap<>();
      result.put("scheme", scheme);
      result.put("sources", sources.size() > 5 ? sources.subList(0, 5) : sources);
      return result;
    } catch (Exception ex) {
      throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Failed to structure discovered scheme.", ex);
    }
  }

  private static String defaultIfBlank(String value, String fallback) {
    return value == null || value.isBlank() ? fallback : value.trim();
  }
}
