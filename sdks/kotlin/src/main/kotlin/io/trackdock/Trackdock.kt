package io.trackdock

import com.google.gson.Gson
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Trackdock Android/JVM client.
 *
 * Pass a persisted [deviceId] (for example, saved in `SharedPreferences`) so anonymous sessions,
 * funnels, and retention remain linked across app restarts.
 */
class Trackdock(
    private val clientId: String,
    apiUrl: String,
    val deviceId: String = UUID.randomUUID().toString(),
) {
    private val endpoint = URL(apiUrl.trimEnd('/') + "/track")
    private val gson = Gson()
    @Volatile private var profileId: String? = null

    init {
        require(endpoint.protocol in listOf("http", "https") && endpoint.host.isNotBlank())
        require(clientId.isNotBlank() && deviceId.isNotBlank())
    }

    suspend fun track(name: String, properties: Map<String, Any?> = emptyMap()) =
        send("track", properties, "name" to name)

    suspend fun appLaunch(properties: Map<String, Any?> = emptyMap()) = track("app_launch", properties)

    suspend fun screenView(screen: String, properties: Map<String, Any?> = emptyMap()) =
        send("track", properties, "name" to "screen_view", "path" to "/" + screen.trimStart('/'))

    suspend fun identify(
        profileId: String,
        properties: Map<String, Any?> = emptyMap(),
        email: String? = null,
        firstName: String? = null,
        lastName: String? = null,
        avatar: String? = null,
    ) {
        require(profileId.isNotBlank())
        this.profileId = profileId
        // Server reads top-level profile traits from payload rather than payload.properties.
        val fields = buildList {
            add("profileId" to profileId)
            if (email != null) add("email" to email)
            if (firstName != null) add("firstName" to firstName)
            if (lastName != null) add("lastName" to lastName)
            if (avatar != null) add("avatar" to avatar)
        }
        send("identify", properties, *fields.toTypedArray())
    }

    suspend fun alias(profileId: String) {
        require(profileId.isNotBlank() && profileId != deviceId)
        this.profileId = profileId
        send("alias", emptyMap(), "profileId" to profileId)
    }

    fun clear() { profileId = null }

    suspend fun increment(property: String, value: Double = 1.0) =
        send("increment", emptyMap(), "property" to property, "value" to value)

    suspend fun decrement(property: String, value: Double = 1.0) =
        send("decrement", emptyMap(), "property" to property, "value" to value)

    suspend fun revenue(amount: Double, currency: String = "USD", properties: Map<String, Any?> = emptyMap()) =
        send("revenue", properties, "name" to "\$revenue", "revenue" to amount, "currency" to currency.uppercase())

    suspend fun trackAiGeneration(
        model: String, provider: String = "custom", inputTokens: Int = 0, outputTokens: Int = 0,
        costUsd: Double = 0.0, latencyMs: Double = 0.0, status: String = "ok",
        properties: Map<String, Any?> = emptyMap(),
    ) = track("\$ai_generation", properties + mapOf(
        "model" to model, "provider" to provider, "input_tokens" to inputTokens,
        "output_tokens" to outputTokens, "cost_usd" to costUsd, "latency_ms" to latencyMs, "status" to status,
    ))

    private suspend fun send(type: String, properties: Map<String, Any?>, vararg fields: Pair<String, Any>) {
        // Snapshot identity before switching dispatchers so a later logout cannot relabel this event.
        val payload = mapOf(
            "source" to "mobile", "deviceId" to deviceId, "profileId" to profileId,
            "timestamp" to System.currentTimeMillis(), "properties" to (mapOf("os" to "Android") + properties),
            *fields,
        )
        withContext(Dispatchers.IO) {
            val body = gson.toJson(mapOf("type" to type, "payload" to payload)).toByteArray()
            val connection = endpoint.openConnection() as HttpURLConnection
            try {
                connection.requestMethod = "POST"
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 10000
                connection.readTimeout = 10000
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setRequestProperty("trackdock-client-id", clientId)
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { it.write(body) }
                val status = connection.responseCode
                if (status !in 200..299) throw IOException("Trackdock HTTP $status")
            } finally {
                connection.disconnect()
            }
        }
    }
}
