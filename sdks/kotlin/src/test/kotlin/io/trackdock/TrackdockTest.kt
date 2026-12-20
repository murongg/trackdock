package io.trackdock

import com.google.gson.JsonParser
import com.sun.net.httpserver.HttpServer
import java.io.IOException
import java.net.InetSocketAddress
import java.util.concurrent.LinkedBlockingQueue
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class TrackdockTest {
    @Test fun sendsMobileEventsAndSurfacesFailures() = runBlocking {
        val events = LinkedBlockingQueue<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/prefix/track") { exchange ->
            val body = exchange.requestBody.bufferedReader().use { it.readText() }
            val valid = exchange.requestMethod == "POST" &&
                exchange.requestHeaders.getFirst("trackdock-client-id") == "td_pub_demo"
            events.add(body)
            exchange.sendResponseHeaders(if (!valid) 401 else if ("synth_failure" in body) 503 else 202, -1)
            exchange.close()
        }
        server.start()
        try {
            val td = Trackdock("td_pub_demo", "http://127.0.0.1:${server.address.port}/prefix/", "synth_device")
            td.appLaunch()
            td.identify(
                "synth_user",
                mapOf("plan" to "demo"),
                email = "synth@example.test",
                firstName = "Synth",
                lastName = "User",
                avatar = "https://cdn.example.test/avatar.png",
            )
            td.screenView("Editor")
            td.track("synth_event", mapOf("text" to "a\"b\n"))
            td.increment("credits")
            td.decrement("credits", 2.0)
            td.trackAiGeneration("synth_model", inputTokens = 12, latencyMs = 45.0)
            td.clear()
            td.revenue(7.5, "eur")

            td.alias("synth_linked")
            td.track("linked_event")
            val batch = events.map { JsonParser.parseString(it).asJsonObject }
            assertEquals(listOf("track", "identify", "track", "track", "increment", "decrement", "track", "revenue", "alias", "track"),
                batch.map { it["type"].asString })
            val p = batch.map { it["payload"].asJsonObject }
            assertTrue(p.all { it["source"].asString == "mobile" && it["deviceId"].asString == "synth_device" })
            assertEquals("app_launch", p[0]["name"].asString)
            assertEquals("synth@example.test", p[1]["email"].asString)
            assertEquals("Synth", p[1]["firstName"].asString)
            assertEquals("User", p[1]["lastName"].asString)
            assertEquals("https://cdn.example.test/avatar.png", p[1]["avatar"].asString)
            assertEquals("demo", p[1]["properties"].asJsonObject["plan"].asString)
            assertEquals("synth_user", p[2]["profileId"].asString)
            assertEquals("/Editor", p[2]["path"].asString)
            assertEquals("a\"b\n", p[3]["properties"].asJsonObject["text"].asString)
            assertEquals(2, p[5]["value"].asInt)
            assertEquals("\$ai_generation", p[6]["name"].asString)
            assertEquals(12, p[6]["properties"].asJsonObject["input_tokens"].asInt)
            assertFalse(p[7].has("profileId"))
            assertEquals("EUR", p[7]["currency"].asString)
            assertEquals("synth_linked", p[9]["profileId"].asString)
            assertEquals("Android", p[9]["properties"].asJsonObject["os"].asString)
            assertTrue(runCatching { td.alias("synth_device") }.isFailure)
            val error = runCatching { td.track("synth_failure") }.exceptionOrNull()
            assertTrue(error is IOException && error.message.orEmpty().contains("503"))
        } finally {
            server.stop(0)
        }
    }
}
