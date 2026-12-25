#AVVIARLO
node server.js --config tts.config.pocket-it.json -v


#DIPENDENZE DA INSTALLARE
c:\ffmpeg\bin\ffplay.exe
c:\llama-cpp\llama-tts.exe
c:\llama-cpp\models\pocket-tts-italian-gguf
c:\llama-cpp\models\mmproj-pocket-tts-italian.gguf

cd C:\llama-cpp\models
curl -L -O https://huggingface.co/EryriLabs/pocket-tts-GGUF/resolve/main/italian/pocket-tts-italian.gguf
curl -L -O https://huggingface.co/EryriLabs/pocket-tts-GGUF/resolve/main/italian/mmproj-pocket-tts-italian.gguf


#TEST 
llama-tts.exe -m models\pocket-tts-italian.gguf -mm models\mmproj-pocket-tts-italian.gguf -p "Buongiorno a tutti. Questa e una prova della sintesi vocale in italiano, con una frase abbastanza lunga." --tts-speaker-file test.wav -o pocket3.wav
C:\ffmpeg\bin\ffplay.exe -nodisp -autoexit pocket3.wav
