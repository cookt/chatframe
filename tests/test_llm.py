import json
import os
import unittest
from unittest.mock import patch

from chatframe.llm import ProviderConfig, chat_completion, classifier_disabled, main_config


class FakeResponse:
    def __init__(self, payload: dict):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def read(self):
        return json.dumps(self.payload).encode("utf-8")


class LlmProviderTests(unittest.TestCase):
    def setUp(self):
        self.env_patch = patch.dict(os.environ, {}, clear=True)
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)

    def test_local_openai_compatible_defaults_to_ollama_port(self):
        os.environ["CHATFRAME_LLM_PROVIDER"] = "openai-compatible"

        config = main_config()

        self.assertEqual(config.provider, "openai-compatible")
        self.assertEqual(config.model, "llama3.2")
        self.assertEqual(config.base_url, "http://localhost:11434/v1")

    def test_disable_classifier_env_flag(self):
        os.environ["CHATFRAME_DISABLE_CLASSIFIER"] = "true"

        self.assertTrue(classifier_disabled())

    def test_openai_compatible_chat_completion_payload(self):
        captured = {}

        def fake_urlopen(request, timeout):
            captured["url"] = request.full_url
            captured["headers"] = dict(request.header_items())
            captured["payload"] = json.loads(request.data.decode("utf-8"))
            return FakeResponse({"choices": [{"message": {"content": "hello"}}]})

        config = ProviderConfig(
            provider="openai-compatible",
            model="local-model",
            base_url="http://localhost:1234/v1",
            api_key="test-key",
        )
        with patch("urllib.request.urlopen", fake_urlopen):
            out = chat_completion(config, "system", [{"role": "user", "content": "hi"}])

        self.assertEqual(out, "hello")
        self.assertEqual(captured["url"], "http://localhost:1234/v1/chat/completions")
        self.assertEqual(captured["payload"]["model"], "local-model")
        self.assertEqual(captured["payload"]["messages"][0]["role"], "system")
        self.assertEqual(captured["payload"]["messages"][1]["content"], "hi")
        self.assertEqual(captured["headers"]["Authorization"], "Bearer test-key")

    def test_ollama_chat_completion_payload(self):
        captured = {}

        def fake_urlopen(request, timeout):
            captured["url"] = request.full_url
            captured["payload"] = json.loads(request.data.decode("utf-8"))
            return FakeResponse({"message": {"content": "hello from ollama"}})

        config = ProviderConfig(
            provider="ollama",
            model="llama3.2",
            base_url="http://localhost:11434",
        )
        with patch("urllib.request.urlopen", fake_urlopen):
            out = chat_completion(config, "system", [{"role": "user", "content": "hi"}])

        self.assertEqual(out, "hello from ollama")
        self.assertEqual(captured["url"], "http://localhost:11434/api/chat")
        self.assertEqual(captured["payload"]["model"], "llama3.2")
        self.assertFalse(captured["payload"]["stream"])


if __name__ == "__main__":
    unittest.main()
