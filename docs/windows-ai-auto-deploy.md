# Windows 로컬 AI 자동 배포

이 예약 작업은 GitLab의 `hamkke-jaram/hamkke-ai` 운영 브랜치를 확인하고, 새 커밋을 별도 폴더에서 검증한 뒤 같은 PC의 AI 서비스에 적용합니다. 웹·API용 AWS 배포, Windows의 기존 AI 및 SSH 터널 예약 작업과는 별개입니다.

## 등록 전 확인

- 로컬 AI를 실행하는 Windows 사용자로 로그인합니다. 이 계정이 기존 DPAPI 파일을 읽을 수 있어야 합니다.
- Windows에 PowerShell 7, Node.js 24, Git, Ollama와 서비스에 필요한 모델이 있어야 합니다.
- 운영 AI 체크아웃에서 `gitlab` 원격의 `main`을 읽을 수 있어야 합니다. 예약 작업은 Git Credential Manager의 현재 사용자 자격 증명으로 대화상자 없이 인증합니다. 권한을 분리할 때는 이 GitLab 프로젝트의 HTTPS `read_repository` 권한만 부여한 자격 증명을 사용하고 아래 `Check`로 확인합니다. 토큰 값을 URL, 스크립트, 작업 인자 또는 로그에 넣지 않습니다. [GitLab 배포 토큰 안내](https://docs.gitlab.com/user/project/deploy_tokens/)
- 운영 체크아웃은 변경 사항이 없는 `main`이어야 합니다. 알려진 실패 버전에서 복구 중일 때는 배포 기록을 사용합니다.

검증한 릴리스 디렉터리의 `deploy`에서 실행합니다. 실제 운영 체크아웃과 기존 Windows 실행 설정 폴더를 명시합니다.

```powershell
$repo = 'C:\service\hamkke-ai'
$runtime = 'C:\service\runtime'
pwsh.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File .\Watch-HamkkeAi.ps1 `
  -Repository $repo -RuntimeDirectory $runtime -Mode Check
```

`Check`는 GitLab과 현재 버전의 차이를 출력합니다. 서비스를 다시 시작하거나 운영 소스를 변경하지 않습니다.

## 현재 사용자 예약 작업 등록

```powershell
pwsh.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File .\Register-HamkkeAiAutoDeploy.ps1 `
  -Repository $repo -RuntimeDirectory $runtime
```

`HamkkeJaram-AI-AutoDeploy`는 등록 약 45초 후 첫 확인을 하고 5분마다 다시 확인합니다. 같은 Windows 계정으로 로그인할 때도 확인합니다. 작업을 등록하자마자 실행하려면 `-RunNow`를 추가합니다. PowerShell 7 실행 파일을 명시하려면 `-PowerShellExecutable`을 사용합니다. PC가 꺼져 있거나 해당 Windows 사용자가 로그아웃한 동안에는 작업이 실행되지 않습니다.

예약 작업은 원본 코드의 SHA-256으로 이름을 붙인 배포 스크립트 사본을 실행합니다. 사본은 운영 체크아웃 밖의 `runtime/ai-gitlab-deploy`에 저장됩니다. 이 폴더에서 `deploy.log`와 `release.json`을 확인할 수 있습니다. 업데이터 자체를 교체하려면 새 버전을 검증한 뒤 등록 명령을 다시 실행합니다.

새 버전은 별도 체크아웃에서 의존성 설치와 타입 검사, 테스트를 거칩니다. AI가 요청을 처리 중이면 배포를 미룹니다. 정상 시작이 확인되면 `release.json`에 커밋과 로컬 AI 프로세스 ID를 기록합니다. 새 프로세스가 준비 상태에 도달하지 못하면 직전에 정상 동작한 커밋으로 돌아갑니다.

자동 배포만 일시 중지하려면 `Disable-ScheduledTask -TaskName HamkkeJaram-AI-AutoDeploy`를 실행합니다. AI 및 SSH 터널 예약 작업에는 영향을 주지 않습니다.
