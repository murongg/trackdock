use thiserror::Error;

pub type TrackdockResult<T> = Result<T, TrackdockError>;

#[derive(Debug, Error)]
pub enum TrackdockError {
    #[error("ingestion rate limit exceeded")]
    RateLimited,
    #[error("invalid input: {0}")]
    InvalidInput(String),

    #[error("unauthorized: {0}")]
    Unauthorized(String),

    #[error("not found: {0}")]
    NotFound(String),

    #[error("storage error: {0}")]
    Storage(String),

    #[error("temporarily unavailable: {0}")]
    Unavailable(String),

    #[error("not implemented: {0}")]
    NotImplemented(String),

    #[error("internal error: {0}")]
    Internal(String),
}
