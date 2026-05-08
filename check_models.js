 const { GoogleGenerativeAI } = require("@google/generative-ai");
const genAI = new GoogleGenerativeAI("AIzaSyDsU-Y6VsoeNo0gTzEYQO_JsWJxofLNfc4");

async function listMyModels() {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyDsU-Y6VsoeNo0gTzEYQO_JsWJxofLNfc4`);
    const data = await response.json();
    console.log("您的 API 支援以下模型：");
    data.models.forEach(model => console.log(model.name));
}

listMyModels();