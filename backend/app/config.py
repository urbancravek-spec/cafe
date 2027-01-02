from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = Field(
        default="sqlite:///./urbancrave.db",
        validation_alias=AliasChoices("CAFE_DATABASE_URL", "DATABASE_URL"),
    )

    @field_validator("database_url", mode="before")
    @classmethod
    def normalize_database_url(cls, v: str) -> str:
        if not v or not isinstance(v, str):
            return "sqlite:///./urbancrave.db"
        url = v.strip()
        if url.startswith("postgres://"):
            return "postgresql://" + url[len("postgres://"):]
        if url.startswith(("postgresql://", "postgresql+", "sqlite://")):
            return url
        return "sqlite:///./urbancrave.db"
    jwt_secret: str = "CHANGE_ME"
    jwt_expire_hours: int = 16
    public_web_url: str = "http://localhost:3000"
    upload_dir: str = "uploads"

    razorpay_key_id: str = ""
    razorpay_key_secret: str = ""
    razorpay_webhook_secret: str = ""

    wa_verify_token: str = "bunty-verify"
    wa_app_secret: str = ""
    wa_access_token: str = ""
    wa_phone_number_id: str = ""
    wa_confirm_template: str = "order_confirmation"
    wa_otp_template: str = "login_otp"
    wa_table_assigned_template: str = ""
    wa_order_ready_template: str = ""
    wa_order_rejected_template: str = ""
    wa_template_lang: str = "en"

    gemini_api_key: str = ""
    openai_api_key: str = ""
    google_client_id: str = ""
    firebase_api_key: str = ""
    firebase_service_account_json: str = ""

    # Super Admin seed credentials (set SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD in env)
    super_admin_email: str = "admin@urbancrave.in"
    super_admin_password: str = "Admin@1234"

    # Auth
    access_token_minutes: int = 60
    refresh_token_days: int = 30
    auth_dev_return_codes: bool = True   # DEV ONLY: echo OTP codes in API responses. Set False in production.
    github_client_id: str = ""
    github_client_secret: str = ""
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_from: str = "Urban Crave <no-reply@urbancrave.in>"
    brevo_api_key: str = ""
    resend_api_key: str = ""
    twilio_account_sid: str = ""
    twilio_auth_token: str = ""
    twilio_from_number: str = ""

    # Pluggable file storage: "cloudinary" | "r2" | "local"
    storage_provider: str = "cloudinary"
    cloudinary_cloud_name: str = ""
    cloudinary_api_key: str = ""
    cloudinary_api_secret: str = ""

    # Cloudflare R2 / S3-compatible object storage
    s3_endpoint_url: str = ""      # e.g. https://<account_id>.r2.cloudflarestorage.com
    s3_access_key_id: str = ""
    s3_secret_access_key: str = ""
    s3_bucket: str = ""
    s3_public_url: str = ""        # e.g. https://pub-xxxx.r2.dev or https://cdn.yourdomain.com


settings = Settings()
